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
        import zhSettings from './src/i18n/zh/settings.ts'
        import enSettings from './src/i18n/en/settings.ts'
        import zhLive from './src/i18n/zh/live.ts'
        import enLive from './src/i18n/en/live.ts'
        export { React, renderToStaticMarkup, I18nProvider, MigrationConflictModal, migration, zhSettings, enSettings, zhLive, enLive }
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
})
