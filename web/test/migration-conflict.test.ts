import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, type Plugin } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')

const makeViteShimPlugin = (): Plugin => ({
  name: 'vite-shim',
  setup(b) {
    b.onResolve({ filter: /\.(css|png|jpg|jpeg|webp|woff2?)$/ }, (args) => ({ path: args.path, namespace: 'empty-asset' }))
    b.onLoad({ filter: /.*/, namespace: 'empty-asset' }, () => ({ contents: 'export default ""', loader: 'js' }))
    b.onResolve({ filter: /\?raw$/ }, (args) => ({
      path: resolve(args.resolveDir, args.path.replace(/\?raw$/, '')),
      namespace: 'raw-text',
    }))
    b.onLoad({ filter: /.*/, namespace: 'raw-text' }, (args) => ({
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
    b.onLoad({ filter: /src\/ui\/index\.tsx$/ }, (args) => ({
      contents: readFileSync(args.path, 'utf8').replace(
        /return createPortal\(([\s\S]*?),\s*document\.body\)/g,
        'return ($1)',
      ),
      loader: 'tsx',
    }))
    b.onLoad({ filter: /src\/lib\/store\.tsx$/ }, () => ({
      contents: `
        export const useStore = () => ({
          lang: 'zh',
          setLang: () => {},
          theme: 'light',
          setTheme: () => {},
          accent: 'blue',
          setAccent: () => {},
          toast: () => {},
        })
      `,
      loader: 'js',
    }))
  },
})

const cjsBanner = `import { createRequire as __aaCreateRequire } from 'node:module'; const require = __aaCreateRequire(${JSON.stringify('file://' + resolve(webRoot, 'package.json'))});`

let cachedBundle: Promise<{
  React: typeof import('react')
  renderToStaticMarkup: typeof import('react-dom/server').renderToStaticMarkup
  I18nProvider: typeof import('../src/lib/i18n.tsx').I18nProvider
  MigrationConflictModal: typeof import('../src/features/devices/MigrationConflictModal.tsx').MigrationConflictModal
  migration: typeof import('../src/lib/migration.ts')
  migrationHydrate: typeof import('../src/lib/migrationHydrate.ts')
  zhSettings: Record<string, string>
  enSettings: Record<string, string>
  zhLive: Record<string, string>
  enLive: Record<string, string>
}> | null = null

function loadBundle() {
  if (!cachedBundle) cachedBundle = _loadBundle()
  return cachedBundle
}

async function _loadBundle() {
  const out = await build({
    stdin: {
      contents: `
        import React from 'react'
        import { renderToStaticMarkup } from 'react-dom/server'
        import { I18nProvider } from './src/lib/i18n.tsx'
        import { MigrationConflictModal } from './src/features/devices/MigrationConflictModal.tsx'
        import * as migration from './src/lib/migration.ts'
        import * as migrationHydrate from './src/lib/migrationHydrate.ts'
        import zhSettings from './src/i18n/zh/settings.ts'
        import enSettings from './src/i18n/en/settings.ts'
        import zhLive from './src/i18n/zh/live.ts'
        import enLive from './src/i18n/en/live.ts'
        export { React, renderToStaticMarkup, I18nProvider, MigrationConflictModal, migration, migrationHydrate, zhSettings, enSettings, zhLive, enLive }
      `,
      resolveDir: webRoot,
      loader: 'tsx',
    },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    jsx: 'automatic',
    logLevel: 'silent',
    define: { 'import.meta.env': '{"DEV":true}' },
    banner: { js: cjsBanner },
    plugins: [makeViteShimPlugin()],
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64'))
}

function makeSummary(overrides: Record<string, unknown> = {}) {
  return {
    version: 1 as const,
    hubId: 'hub_test',
    generatedAt: Date.now(),
    hasUserData: true,
    docs: { total: 6, userDocs: 4, memoryDocs: 1, folders: 2, assets: 1, lastUpdatedAt: Date.now(), samplePaths: ['notes/a'] },
    chief: {
      hasSession: true,
      sessionCount: 1,
      turnCount: 8,
      messageCount: 16,
      lastAt: Date.now(),
      memoryChars: 420,
      modelConfigured: true,
      modelName: 'gpt-4.1',
      protocol: 'openai',
      subordinateBotsCount: 1,
      subordinateBotNames: ['研究助手'],
    },
    sessions: { total: 3, chiefSessions: 1, botSessions: 1, cliSessions: 1, archivedSessions: 0, lastAt: Date.now() },
    structured: { projects: 2, tasks: 3, sources: 1, rules: 1, watchers: 1, reminders: 2, mcpServers: 1, builtinBotRules: 1, calendarAccounts: 0 },
    recentActivityAt: Date.now(),
    ...overrides,
  }
}

test('migration helpers pick safe defaults, skip prompt when local is empty, and format report toasts cleanly', async () => {
  const { migration, zhSettings, enSettings, zhLive, enLive } = await loadBundle()

  const localOnlyInspection = {
    pendingJoinId: 'mig_1',
    url: 'https://srv.example.com',
    scenario: 'local_only' as const,
    needsChoice: true,
    supportsMigrationApi: true,
    localLive: true,
    localSummary: makeSummary(),
    remoteSummary: makeSummary({
      hasUserData: false,
      docs: { total: 0, userDocs: 0, memoryDocs: 0, folders: 0, assets: 0, lastUpdatedAt: null, samplePaths: [] },
      chief: { hasSession: false, sessionCount: 0, turnCount: 0, messageCount: 0, lastAt: null, memoryChars: 0, modelConfigured: false, modelName: null, protocol: null, subordinateBotsCount: 0, subordinateBotNames: [] },
      structured: { projects: 0, tasks: 0, sources: 0, rules: 0, watchers: 0, reminders: 0, mcpServers: 0, builtinBotRules: 0, calendarAccounts: 0 },
    }),
    preview: null,
    localModel: { protocol: 'openai', model: 'gpt-4.1', url: 'https://api.openai.com/v1' },
  }
  assert.equal(migration.shouldPromptMigration(localOnlyInspection), true)
  const localOnlyDefault = migration.defaultMigrationPlanFor(localOnlyInspection)
  assert.equal(localOnlyDefault.strategy, 'merge')
  assert.equal(localOnlyDefault.chiefPolicy, 'keep_server_handoff')

  const bothInspection = {
    ...localOnlyInspection,
    scenario: 'both_have_data' as const,
    remoteSummary: makeSummary({ chief: { ...makeSummary().chief, modelName: 'claude-sonnet-4' } }),
  }
  const bothDefault = migration.defaultMigrationPlanFor(bothInspection)
  assert.equal(bothDefault.strategy, 'server_only', 'when both sides have data, default strategy must be the safest server_only')
  assert.equal(bothDefault.modelPolicy, 'keep_server')

  // beginDesktopRemoteConnect skips modal when local has no data (`needsChoice: false`)
  let completedCalls = 0
  const autoRes = await migration.beginDesktopRemoteConnect(
    {
      status: async () => ({ ok: true, value: {} }),
      startLocal: async () => ({ ok: true, value: { hub: { url: 'http://127.0.0.1:1', token: 't' } } }),
      connectRemote: async () => ({ ok: true, value: { hub: { url: 'http://127.0.0.1:1', token: 't' } } }),
      scanAgents: async () => ({ ok: true, value: [] }),
      configureModel: async () => ({ ok: true, value: { latencyMs: 1 } }),
      openAssistant: async () => ({ ok: true, value: { hub: { url: 'http://127.0.0.1:1', token: 't' }, sessionId: 's' } }),
      enableAgents: async () => ({ ok: true, value: {} }),
      disconnectAgent: async () => ({ ok: true, value: {} }),
      joinRemote: async () => ({ ok: true, value: { hub: { url: 'http://127.0.0.1:1', token: 't' }, deviceId: 'd' } }),
      provisionServer: async () => ({ ok: false, error: { message: 'unused' } }),
      inspectMigration: async () => ({ ok: true, value: { ...bothInspection, scenario: 'remote_only', needsChoice: false } }),
      completeRemoteSwitch: async () => {
        completedCalls++
        return { ok: true, value: { hub: { url: 'http://127.0.0.1:47921', token: 'tok_remote' }, deviceId: 'dev_r' } }
      },
    },
    { url: 'https://srv.example.com', code: 'CODE-1234' },
  )
  assert.equal(autoRes.kind, 'connected')
  assert.equal(completedCalls, 1)

  // All migration i18n keys exist symmetrically in zh & en
  const migKeysZh = Object.keys(zhSettings).filter((k) => k.startsWith('migration.') || k.startsWith('vaultSync.'))
  const migKeysEn = Object.keys(enSettings).filter((k) => k.startsWith('migration.') || k.startsWith('vaultSync.'))
  assert.deepEqual(migKeysZh.sort(), migKeysEn.sort())
  assert.ok(migKeysZh.length >= 40)
  for (const k of ['live.err.E_MIGRATION_EXPIRED', 'live.err.E_MIGRATION_EXPORT_FAILED', 'live.err.E_MIGRATION_APPLY_FAILED']) {
    assert.ok(zhLive[k], `missing zh key ${k}`)
    assert.ok(enLive[k], `missing en key ${k}`)
  }
})

test('MigrationConflictModal renders comparison cards, conflict chips, and all 3 strategy choices in both_have_data mode', async () => {
  const { React, renderToStaticMarkup, I18nProvider, MigrationConflictModal } = await loadBundle()

  const inspection = {
    pendingJoinId: 'mig_render_1',
    url: 'https://cloud.example.com',
    scenario: 'both_have_data' as const,
    needsChoice: true,
    supportsMigrationApi: true,
    localLive: true,
    localSummary: makeSummary(),
    remoteSummary: makeSummary({
      docs: { total: 9, userDocs: 7, memoryDocs: 2, folders: 3, assets: 0, lastUpdatedAt: Date.now(), samplePaths: ['notes/cloud'] },
      chief: { ...makeSummary().chief, turnCount: 15, modelName: 'claude-sonnet-4' },
    }),
    preview: {
      docs: {
        localOnly: ['notes/local-only'],
        remoteOnly: ['notes/cloud'],
        identical: [],
        conflicts: [
          { path: 'notes/shared', localUpdatedAt: 1, remoteUpdatedAt: 2, localSize: 100, remoteSize: 120, canAutoMerge3: false, isMemoryDoc: false, isSystemDoc: false },
        ],
      },
      assets: { localOnly: 1, conflicts: 0, identical: 0 },
      projects: { localOnly: ['p1'], overlapping: [] },
      tasks: { localOnly: 1, overlapping: 0 },
      sources: { localOnly: [], overlapping: [] },
      rules: { localOnly: 0, overlapping: 0 },
      watchers: { localOnly: 0, overlapping: 0 },
      reminders: { localOnly: 0, overlapping: 0 },
      mcpServers: { localOnly: [], overlapping: [] },
      chief: { localTurns: 8, localMessages: 16, localLastAt: Date.now(), remoteTurns: 15, remoteMessages: 30, remoteLastAt: Date.now(), hasConflict: true },
      model: { localConfigured: true, localModel: 'gpt-4.1', remoteConfigured: true, remoteModel: 'claude-sonnet-4', differs: true },
    },
    localModel: { protocol: 'openai', model: 'gpt-4.1', url: 'https://api.openai.com/v1' },
  }

  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(MigrationConflictModal, {
        open: true,
        inspection,
        onConfirm: () => {},
        onCancel: () => {},
      }),
    ),
  )

  assert.match(html, /data-testid="migration-conflict-modal"/)
  assert.match(html, /data-scenario="both_have_data"/)
  assert.match(html, /data-testid="migration-side-local"/)
  assert.match(html, /data-testid="migration-side-remote"/)
  assert.match(html, /data-testid="migration-conflict-banner"/)
  assert.match(html, /notes\/shared/)
  assert.match(html, /data-testid="migration-strategy-server_only"/)
  assert.match(html, /data-testid="migration-strategy-merge"/)
  assert.match(html, /data-testid="migration-strategy-local_override"/)
  assert.match(html, /gpt-4\.1/)
  assert.match(html, /claude-sonnet-4/)
  assert.ok(html.includes('mig-overlay-scrim'), 'MigrationConflictModal scrim must carry stacking class above SetupAgentModal')
  assert.ok(html.includes('mig-overlay-dialog'), 'MigrationConflictModal dialog must carry stacking class above SetupAgentModal')

  // Verify z-index hierarchy: MigrationConflictModal (92/93) > SetupAgentModal (90) and < Toasts (95)
  const migCss = readFileSync(resolve(webRoot, 'src/features/devices/migration-conflict-modal.css'), 'utf8')
  const settingsCss = readFileSync(resolve(webRoot, 'src/pages/settings/settings.css'), 'utf8')
  const scrimZ = Number(/\.scrim\.mig-overlay-scrim\s*\{[^}]*z-index:\s*(\d+)/.exec(migCss)?.[1] || 0)
  const dialogZ = Number(/mig-overlay-dialog\s*\{[^}]*z-index:\s*(\d+)/.exec(migCss)?.[1] || 0)
  const setupBackdropZ = Number(/\.setup-modal-backdrop\s*\{[^}]*z-index:\s*(\d+)/.exec(settingsCss)?.[1] || 0)
  assert.ok(scrimZ > setupBackdropZ, `mig-overlay-scrim z-index (${scrimZ}) must exceed setup-modal-backdrop (${setupBackdropZ})`)
  assert.ok(dialogZ > scrimZ && dialogZ < 95, `mig-overlay-dialog z-index (${dialogZ}) must sit above scrim and below toasts (95)`)

  // Already-connected post-switch modal renders "稍后处理" instead of destructive "取消"
  const connectedHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(MigrationConflictModal, {
        open: true,
        inspection: { ...inspection, alreadyConnected: true },
        onConfirm: () => {},
        onCancel: () => {},
      }),
    ),
  )
  assert.ok(connectedHtml.includes('稍后处理'), 'Post-connect conflict modal should render "稍后处理" secondary action')

  // Global PendingMigrationHost is mounted in App.tsx and SetupAgentModal coordinates ownership + Escape guard
  const appSrc = readFileSync(resolve(webRoot, 'src/App.tsx'), 'utf8')
  const modalSrc = readFileSync(resolve(webRoot, 'src/pages/settings/SetupAgentModal.tsx'), 'utf8')
  assert.ok(appSrc.includes('<PendingMigrationHost />'), 'App.tsx must mount global PendingMigrationHost')
  assert.ok(modalSrc.includes('setSetupModalOwnsMigration'), 'SetupAgentModal must coordinate ownership with PendingMigrationHost')
  assert.ok(modalSrc.includes('!migrationModalVisible'), 'SetupAgentModal Escape handler must not close SetupAgentModal while MigrationConflictModal is open')
})

test('post-migration hydration populates devices, bots, projects, docs, and priority session histories with monotonic progress', async () => {
  const { migrationHydrate } = await loadBundle()
  const {
    hydrateHubAfterMigration,
    initialMigrationProgress,
    mapBackendMigrationProgress,
    needsAgentReadinessRetry,
    selectPrioritySessionIdsForHydration,
  } = migrationHydrate

  // 1. Backend progress never claims 100% done before client hydration completes
  const mappedDone = mapBackendMigrationProgress({
    pendingJoinId: 'mig_sync_1',
    step: 'done',
    percent: 100,
    messageKey: 'migration.progress.done',
  })
  assert.equal(mappedDone.step, 'sync_hub')
  assert.ok(mappedDone.percent < 100, `backend done must hand off to sync_hub (<100%), got ${mappedDone.percent}`)
  assert.equal(initialMigrationProgress('mig_sync_1', 'server_only', true).percent, 20)
  assert.equal(initialMigrationProgress('mig_sync_1', 'merge', false).step, 'export')

  // 2. Agent readiness check catches missing project keeper bot or awaitingModel Chief
  const projectWithBot = {
    id: 'prj_alpha',
    name: 'Alpha',
    slug: 'alpha',
    description: '',
    status: 'active' as const,
    deviceId: 'dev_srv',
    deviceName: 'Server',
    deviceOnline: true,
    rootPath: '/srv/alpha',
    docPath: 'projects/alpha',
    botAgentId: 'bot_alpha',
    botDeviceId: 'dev_srv',
    botSessionId: 'ses_keeper_old',
    defaultAgentId: null,
    defaultPermission: 'write' as const,
    defaultModel: null,
    defaultEffort: null,
    routingHint: '',
    autonomyMode: 'auto_low_risk' as const,
    statusSummary: '',
    statusMeta: {},
    createdAt: 1,
    updatedAt: 2,
    archivedAt: null,
    hasBot: true,
  }
  const chiefOnly = [
    { id: 'chief', deviceId: 'dev_srv', deviceName: 'Server', deviceOnline: true, kind: 'super', name: 'Anywhere', state: 'ready' },
  ]
  const allAgentsReady = [
    ...chiefOnly,
    { id: 'bot_alpha', deviceId: 'dev_srv', deviceName: 'Server', deviceOnline: true, kind: 'server-bot', name: 'Alpha 小助手', projectId: 'prj_alpha', state: 'ready' },
    { id: 'bot_writer', deviceId: 'dev_srv', deviceName: 'Server', deviceOnline: true, kind: 'server-bot', name: '写作助手', state: 'ready' },
    { id: 'ag_monitor', deviceId: 'dev_srv', deviceName: 'Server', deviceOnline: true, kind: 'server-bot', name: '信息源Bot', state: 'ready' },
  ]
  assert.equal(needsAgentReadinessRetry(chiefOnly, [projectWithBot]), true, 'must retry when declared project bot is not yet in /agents')
  assert.equal(needsAgentReadinessRetry(allAgentsReady, [projectWithBot]), false, 'must skip retry when Chief and all project bots are ready')

  // 3. Priority selection picks Chief -> custom bots -> project keepers -> recent sessions, and flags missing keeper/bot sessions
  const topPageSessions = [
    { id: 'ses_chief', deviceId: 'dev_srv', agentId: 'chief', title: 'Chief', state: 'idle' as const, startedBy: 'user' as const, writes: true, createdAt: 100, lastAt: 500 },
    { id: 'ses_cli_recent', deviceId: 'dev_mac', agentId: 'claude', title: 'Recent CLI', state: 'idle' as const, startedBy: 'user' as const, writes: true, createdAt: 200, lastAt: 900 },
  ]
  const preSel = selectPrioritySessionIdsForHydration({
    agents: allAgentsReady,
    projects: [projectWithBot],
    sessions: topPageSessions,
  })
  assert.deepEqual(preSel.missingKeeperSessionIds, ['ses_keeper_old'])
  assert.deepEqual(preSel.botsWithoutSession, [{ deviceId: 'dev_srv', agentId: 'bot_writer' }])

  // 4. End-to-end hydrateHubAfterMigration retries agents once, fetches missing keeper/bot sessions,
  //    writes all live caches, hydrates docs, preloads snapshots, and reports monotonic progress up to 100%
  const targetHub = { url: 'https://remote.example.test', token: 'tok_remote_123456' }
  let activeHub: { url: string; token: string } | null = { url: 'http://127.0.0.1:64768', token: 'tok_local_123456' }
  let setHubCalls = 0
  let catalogsInvalidated = 0
  let agentFetchCount = 0
  let docsHydrated = 0
  const cached = new Map<string, unknown>()
  const hydratedSnaps: string[] = []
  const progressEvents: Array<{ step: string; percent: number; messageKey: string; messageParams?: Record<string, string | number> }> = []

  const result = await hydrateHubAfterMigration({
    hub: targetHub,
    pendingJoinId: 'mig_sync_1',
    hubSettleMs: 0,
    agentRetryDelayMs: 0,
    maxAgentRetries: 2,
    onProgress: (evt) => progressEvents.push(evt),
    deps: {
      getHub: () => activeHub,
      setHub: (cfg) => { setHubCalls++; activeHub = cfg },
      hubKey: () => 'hk_remote',
      stableHubKey: () => 'https://remote.example.test',
      invalidateAllCatalogs: () => { catalogsInvalidated++ },
      fetchDevices: async () => [
        { id: 'dev_srv', name: 'Server', platform: 'linux', online: true },
        { id: 'dev_ssh_1', name: 'GPU Relay', platform: 'linux', online: true },
      ],
      fetchAgents: async () => {
        agentFetchCount++
        // First response simulates bot still registering; second response has the real bot name
        return agentFetchCount === 1 ? chiefOnly : allAgentsReady
      },
      fetchProjects: async () => [projectWithBot],
      fetchSessions: async () => topPageSessions,
      fetchSessionById: async (id) => (
        id === 'ses_keeper_old'
          ? { id: 'ses_keeper_old', deviceId: 'dev_srv', agentId: 'bot_alpha', title: 'Alpha Keeper', state: 'idle' as const, startedBy: 'user' as const, writes: true, createdAt: 50, lastAt: 400 }
          : null
      ),
      fetchAgentLatestSession: async (_dev, aid) => (
        aid === 'bot_writer'
          ? { id: 'ses_bot_writer', deviceId: 'dev_srv', agentId: 'bot_writer', title: 'Writer Chat', state: 'idle' as const, startedBy: 'user' as const, writes: true, createdAt: 60, lastAt: 450 }
          : null
      ),
      putCache: (k, v) => { cached.set(k, v) },
      hydrateDocs: async () => { docsHydrated++; return 7 },
      ensureSnapshot: async (_hk, sid) => { hydratedSnaps.push(sid) },
      sleep: async () => {},
    },
  })

  assert.equal(setHubCalls, 1)
  assert.equal(catalogsInvalidated, 1)
  assert.equal(agentFetchCount, 2, 'must retry /agents once until declared project keeper Bot appears')
  assert.equal(docsHydrated, 1)
  assert.equal(result.devicesCount, 2)
  assert.equal(result.agentsCount, 4)
  assert.equal(result.docsCount, 7)
  assert.equal(result.sessionsCount, 4, 'must merge missing keeper + custom bot sessions into live sessions cache')
  assert.equal(result.hydratedSessions, 4)
  assert.equal(result.timedOut, false)

  // Verify exact live cache keys match useLiveDevices / useLiveAgents / useLiveProjects / useLiveSessions
  assert.equal((cached.get('live:hk_remote:devices') as unknown[]).length, 2)
  assert.equal((cached.get('live:hk_remote:agents') as unknown[]).length, 4)
  assert.equal((cached.get('live:hk_remote:projects:status=active&include_stats=true') as unknown[]).length, 1)
  assert.equal((cached.get('live:hk_remote:projects:status=active') as unknown[]).length, 1)
  assert.equal((cached.get('live:hk_remote:sessions') as unknown[]).length, 4)

  // Chief, Writer Bot, Alpha Keeper, and Recent CLI must all be hydrated BEFORE done (100%)
  assert.ok(hydratedSnaps.includes('ses_chief'))
  assert.ok(hydratedSnaps.includes('ses_bot_writer'))
  assert.ok(hydratedSnaps.includes('ses_keeper_old'))
  assert.ok(hydratedSnaps.includes('ses_cli_recent'))

  // Progress must be strictly non-decreasing and end at done (100%)
  assert.ok(progressEvents.length >= 5)
  for (let i = 1; i < progressEvents.length; i++) {
    assert.ok(
      progressEvents[i]!.percent >= progressEvents[i - 1]!.percent,
      `progress must be monotonic: ${progressEvents[i - 1]!.percent} -> ${progressEvents[i]!.percent}`,
    )
  }
  assert.equal(progressEvents[0]!.step, 'sync_hub')
  assert.equal(progressEvents[progressEvents.length - 1]!.step, 'done')
  assert.equal(progressEvents[progressEvents.length - 1]!.percent, 100)
})

test('MigrationConflictModal renders properly scaled 0..1 progress bar with interpolated sync counts', async () => {
  const { React, renderToStaticMarkup, I18nProvider, MigrationConflictModal } = await loadBundle()

  const inspection = {
    pendingJoinId: 'mig_prog_1',
    url: 'https://cloud.example.com',
    scenario: 'both_have_data' as const,
    needsChoice: true,
    alreadyConnected: true,
    supportsMigrationApi: true,
    localLive: true,
    localSummary: makeSummary(),
    remoteSummary: makeSummary(),
    preview: null,
    localModel: null,
  }
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(MigrationConflictModal, {
        open: true,
        inspection,
        busy: true,
        progress: {
          pendingJoinId: inspection.pendingJoinId,
          step: 'sync_sessions',
          percent: 88,
          messageKey: 'migration.progress.syncSessionsCount',
          messageParams: { done: 3, total: 10 },
        },
        onConfirm: () => {},
        onCancel: () => {},
      }),
    ),
  )

  assert.ok(html.includes('data-testid="migration-progress"'), 'progress box must render while busy')
  assert.ok(html.includes('aria-valuenow="88"'), `Progress bar aria-valuenow must be 88 (not 8800): ${html}`)
  assert.ok(html.includes('width:88%'), `Progress bar fill width must be 88% (not 8800%): ${html}`)
  assert.ok(html.includes('3/10'), 'Progress box must display interpolated {done}/{total} session count')
  assert.ok(html.includes('88%'), 'Progress box must display percentage text')

  // Guard invariants in PendingMigrationHost & useDesktopRemoteMigration so modal stays open during hydration
  const hostSrc = readFileSync(resolve(webRoot, 'src/features/devices/PendingMigrationHost.tsx'), 'utf8')
  const hookSrc = readFileSync(resolve(webRoot, 'src/features/devices/useDesktopRemoteMigration.ts'), 'utf8')
  assert.ok(hostSrc.includes('if (busyRef.current && !next) return'), 'PendingMigrationHost must not close modal before client hydration finishes')
  assert.ok(hostSrc.includes('hydrateHubAfterMigration'), 'PendingMigrationHost must await hydrateHubAfterMigration')
  assert.ok(hookSrc.includes('if (busyRef.current) return'), 'useDesktopRemoteMigration.clearLocal must not close modal while hydrating')
  assert.ok(hookSrc.includes('hydrateHubAfterMigration'), 'useDesktopRemoteMigration must await hydrateHubAfterMigration')
})
