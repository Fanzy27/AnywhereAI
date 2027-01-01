/**
 * Phase 5 (0.2.0 GA) Web Plugin Marketplace UI (`#/settings/plugins`), Pre-Install Impact Preview Card,
 * Offline/Demo 5+2 Catalog, Filtering, Risk Gate, API Client, Phone Title & Command Palette Unit Tests.
 */
import { before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')

interface MarketplaceTestBundle {
  React: typeof import('react')
  renderToStaticMarkup: typeof import('react-dom/server').renderToStaticMarkup
  I18nProvider: typeof import('../src/lib/i18n.tsx').I18nProvider
  PluginsMarketplace: typeof import('../src/pages/settings/Plugins.tsx').PluginsMarketplace
  PluginImpactPreviewModal: typeof import('../src/pages/settings/PluginImpactPreviewModal.tsx').PluginImpactPreviewModal
  PluginBundleModal: typeof import('../src/pages/plugins/PluginBundleModal.tsx').PluginBundleModal
  InstalledPluginConfigPanel: typeof import('../src/pages/settings/InstalledPluginConfigPanel.tsx').InstalledPluginConfigPanel
  coercePluginSettingsPayload: typeof import('../src/pages/settings/InstalledPluginConfigPanel.tsx').coercePluginSettingsPayload
  PluginSettingsWorkbench: typeof import('../src/pages/settings/PluginSettingsWorkbench.tsx').PluginSettingsWorkbench
  parsePluginSettingsParam: typeof import('../src/pages/settings/PluginSettingsWorkbench.tsx').parsePluginSettingsParam
  resolvePluginWorkbenchSubPages: typeof import('../src/pages/settings/PluginSettingsWorkbench.tsx').resolvePluginWorkbenchSubPages
  sanitizeWorkbenchDynamicLists: typeof import('../src/pages/settings/PluginSettingsWorkbench.tsx').sanitizeWorkbenchDynamicLists
  normalizeDynamicListItems: typeof import('../src/pages/settings/PluginSettingsWorkbench.tsx').normalizeDynamicListItems
  parseDynamicWorkbenchSubKey: typeof import('../src/pages/settings/PluginSettingsWorkbench.tsx').parseDynamicWorkbenchSubKey
  DataPrivacy: typeof import('../src/pages/settings/DataPrivacy.tsx').DataPrivacy
  QuickSettingsPopover: typeof import('../src/features/settings/QuickSettingsPopover.tsx').QuickSettingsPopover
  setPluginsUiState: typeof import('../src/kernel/uiRegistry.ts').setPluginsUiState
  resetUiContributionsForTest: typeof import('../src/kernel/uiRegistry.ts').resetUiContributionsForTest
  phoneBackOf: typeof import('../src/shell/phone.ts').phoneBackOf
  BUILTIN_OFFLINE_BUNDLES: typeof import('../src/pages/settings/pluginMarketplaceModel.ts').BUILTIN_OFFLINE_BUNDLES
  buildOfflineDiscoverItems: typeof import('../src/pages/settings/pluginMarketplaceModel.ts').buildOfflineDiscoverItems
  filterMarketplaceItems: typeof import('../src/pages/settings/pluginMarketplaceModel.ts').filterMarketplaceItems
  resolvePluginPresentation: typeof import('../src/pages/settings/pluginMarketplaceModel.ts').resolvePluginPresentation
  resolveBundleRiskyUninstalledItems: typeof import('../src/pages/settings/pluginMarketplaceModel.ts').resolveBundleRiskyUninstalledItems
  canConfirmInstallPreview: typeof import('../src/pages/settings/pluginMarketplaceModel.ts').canConfirmInstallPreview
  validateRepoSpecInput: typeof import('../src/pages/settings/pluginMarketplaceModel.ts').validateRepoSpecInput
  safeExternalHttpUrl: typeof import('../src/pages/settings/pluginMarketplaceModel.ts').safeExternalHttpUrl
  validateSourceUrlInput: typeof import('../src/pages/settings/pluginMarketplaceModel.ts').validateSourceUrlInput
  encodeBytesToBase64Chunked: typeof import('../src/pages/settings/pluginMarketplaceModel.ts').encodeBytesToBase64Chunked
  resolveSduiTemplateObject: typeof import('../src/features/plugins/sdui/types.ts').resolveSduiTemplateObject
  resolvePluginText: typeof import('../src/lib/api/plugins.ts').resolvePluginText
  phoneLargeTitle: typeof import('../src/shell/phone.ts').phoneLargeTitle
  buildCommandItems: typeof import('../src/features/command/commandModel.ts').buildCommandItems
  formatStorageBytes: typeof import('../src/lib/api/plugins.ts').formatStorageBytes
  fetchMarketplaceDiscover: typeof import('../src/lib/api/plugins.ts').fetchMarketplaceDiscover
  previewMarketplaceInstall: typeof import('../src/lib/api/plugins.ts').previewMarketplaceInstall
  installMarketplacePlugin: typeof import('../src/lib/api/plugins.ts').installMarketplacePlugin
  sideloadPluginFromRepo: typeof import('../src/lib/api/plugins.ts').sideloadPluginFromRepo
  sideloadPluginFromArchive: typeof import('../src/lib/api/plugins.ts').sideloadPluginFromArchive
  exportAnywhereProfile: typeof import('../src/lib/api/plugins.ts').exportAnywhereProfile
  importAnywhereProfile: typeof import('../src/lib/api/plugins.ts').importAnywhereProfile
  fetchArchivedPluginData: typeof import('../src/lib/api/plugins.ts').fetchArchivedPluginData
  deleteRegistrySource: typeof import('../src/lib/api/plugins.ts').deleteRegistrySource
}

let B!: MarketplaceTestBundle

async function loadBundle(): Promise<MarketplaceTestBundle> {
  const out = await build({
    stdin: {
      contents: `
        import * as React from 'react'
        export { React }
        export { renderToStaticMarkup } from 'react-dom/server'
        export { I18nProvider } from './src/lib/i18n.tsx'
        export { PluginsMarketplace } from './src/pages/settings/Plugins.tsx'
        export { PluginImpactPreviewModal } from './src/pages/settings/PluginImpactPreviewModal.tsx'
        export { PluginBundleModal } from './src/pages/plugins/PluginBundleModal.tsx'
        export { InstalledPluginConfigPanel, coercePluginSettingsPayload } from './src/pages/settings/InstalledPluginConfigPanel.tsx'
        export {
          PluginSettingsWorkbench,
          parsePluginSettingsParam,
          resolvePluginWorkbenchSubPages,
          sanitizeWorkbenchDynamicLists,
          normalizeDynamicListItems,
          parseDynamicWorkbenchSubKey,
        } from './src/pages/settings/PluginSettingsWorkbench.tsx'
        export { DataPrivacy } from './src/pages/settings/DataPrivacy.tsx'
        export { QuickSettingsPopover } from './src/features/settings/QuickSettingsPopover.tsx'
        export { setPluginsUiState, resetUiContributionsForTest } from './src/kernel/uiRegistry.ts'
        export { phoneBackOf } from './src/shell/phone.ts'
        export {
          BUILTIN_OFFLINE_BUNDLES,
          buildOfflineDiscoverItems,
          filterMarketplaceItems,
          resolvePluginPresentation,
          resolveBundleRiskyUninstalledItems,
          canConfirmInstallPreview,
          validateRepoSpecInput,
          safeExternalHttpUrl,
          validateSourceUrlInput,
          encodeBytesToBase64Chunked,
        } from './src/pages/settings/pluginMarketplaceModel.ts'
        export { resolveSduiTemplateObject } from './src/features/plugins/sdui/types.ts'
        export { phoneLargeTitle } from './src/shell/phone.ts'
        export { buildCommandItems } from './src/features/command/commandModel.ts'
        export {
          resolvePluginText,
          formatStorageBytes,
          fetchMarketplaceDiscover,
          previewMarketplaceInstall,
          installMarketplacePlugin,
          sideloadPluginFromRepo,
          sideloadPluginFromArchive,
          exportAnywhereProfile,
          importAnywhereProfile,
          fetchArchivedPluginData,
          deleteRegistrySource,
        } from './src/lib/api/plugins.ts'
      `,
      resolveDir: webRoot,
      loader: 'tsx',
    },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    banner: {
      js: `import { createRequire as __aaCreateRequire } from 'node:module'; const require = __aaCreateRequire(${JSON.stringify(resolve(webRoot, 'package.json'))});`,
    },
    plugins: [
      {
        name: 'vite-shim',
        setup(api) {
          api.onResolve({ filter: /\?raw$/ }, (args) => ({ path: args.path, namespace: 'raw-stub' }))
          api.onLoad({ filter: /.*/, namespace: 'raw-stub' }, () => ({ contents: 'export default ""', loader: 'js' }))
          api.onLoad({ filter: /\.(css|svg|png|jpg|webp|woff2?)$/ }, () => ({ contents: 'export default ""', loader: 'js' }))
          api.onLoad({ filter: /src\/lib\/i18n\.tsx$/ }, (args) => {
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
          api.onLoad({ filter: /src\/ui\/index\.tsx$/ }, (args) => ({
            contents: readFileSync(args.path, 'utf8').replace(
              /return createPortal\(([\s\S]*?),\s*document\.body\)/g,
              'return ($1)',
            ),
            loader: 'tsx',
          }))
          api.onLoad({ filter: /src\/lib\/store\.tsx$/ }, () => ({
            contents: `export const useStore = () => ({ toast: () => {}, setCommandOpen: () => {}, devices: [], sources: [], agents: [], theme: 'light', setTheme: () => {}, setLang: () => {} })`,
            loader: 'js',
          }))
        },
      },
    ],
  })
  const code = out.outputFiles[0]!.text
  return (await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)) as MarketplaceTestBundle
}

before(async () => {
  B = await loadBundle()
})

describe('0.2.0 Phase 5: Web Plugin Marketplace UI (#/settings/plugins)', () => {
  test('1. Offline/Demo Discover catalog exposes all 5 official built-ins + 2 flagship community plugins and filters accurately', () => {
    const enabled = new Set(['anywhere.docs', 'anywhere.daily', 'anywhere.inbox', 'anywhere.sources', 'anywhere.reports'])
    const items = B.buildOfflineDiscoverItems(enabled)
    assert.equal(items.length, 7)
    const ids = new Set(items.map((i) => i.id))
    for (const id of [
      'anywhere.docs',
      'anywhere.daily',
      'anywhere.inbox',
      'anywhere.sources',
      'anywhere.reports',
      'community.git-worktree',
      'community.literature',
    ]) {
      assert.ok(ids.has(id), `Expected offline catalog to include ${id}`)
    }

    const devOnly = B.filterMarketplaceItems(items, { query: '', category: 'devtools', tier: 'all' })
    assert.deepEqual(devOnly.map((i) => i.id), ['community.git-worktree'])

    const searchPdf = B.filterMarketplaceItems(items, { query: 'PDF', category: 'all', tier: 'all' })
    assert.deepEqual(searchPdf.map((i) => i.id), ['community.literature'])

    const officialOnly = B.filterMarketplaceItems(items, { query: '', category: 'all', tier: 'official' })
    assert.equal(officialOnly.length, 5)
  })

  test('2. SSR renders Plugin Marketplace with all 4 tabs, offline banner, and 5+2 plugin cards in both zh and en', () => {
    for (const lang of ['zh', 'en'] as const) {
      const html = B.renderToStaticMarkup(
        B.React.createElement(
          B.I18nProvider,
          { lang },
          B.React.createElement(B.PluginsMarketplace, { go: () => {} }),
        ),
      )
      assert.ok(html.includes('data-testid="plugin-marketplace"'))
      assert.ok(html.includes('data-testid="pm-tab-discover"'))
      assert.ok(html.includes('data-testid="pm-tab-installed"'))
      assert.ok(html.includes('data-testid="pm-tab-archived"'))
      assert.ok(html.includes('data-testid="pm-tab-developer"'))
      assert.ok(html.includes('data-testid="pm-card-anywhere.docs"'))
      assert.ok(html.includes('data-testid="pm-card-community.git-worktree"'))
      assert.ok(html.includes('data-testid="pm-card-community.literature"'))
    }
  })

  test('3. AI-Native Pre-Install Impact Preview Card renders tools/budget/bots/privacy and enforces risk confirmation gate', () => {
    const samplePreview = {
      pluginId: 'community.git-worktree',
      slug: 'gitwt',
      version: '1.0.0',
      displayName: { zh: 'Git & Worktree 工作流', en: 'Git & Worktree' },
      description: { zh: 'Worktree 工作流', en: 'Worktree DevOps' },
      icon: 'git-branch',
      presentation: {
        tagline: { zh: '独立 Worktree 隔离开发', en: 'Isolated worktree per chat' },
        highlights: [
          {
            title: { zh: '独立隔离工作区', en: 'Isolated Worktree Per Chat' },
            description: { zh: '保持主分支始终干净', en: 'Keeps main checkout spotless' },
          },
        ],
      },
      trustTier: 'community_local' as const,
      capabilityTier: 'high_risk_human_gate' as const,
      origin: 'registry' as const,
      requiresRiskConfirmation: true,
      riskWarnings: ['High-capability plugin'],
      riskWarningItems: [
        {
          code: 'high_capability' as const,
          severity: 'warn' as const,
          title: { zh: '具备写入能力（人工确认护栏）', en: 'Declares write/action tools' },
          detail: { zh: '推送与 PR 结论必须由你确认。', en: 'Pushes and PR verdicts require human confirmation.' },
        },
      ],
      tools: [
        {
          name: 'push_branch',
          wireName: 'mcp__aa__gitwt_push_branch',
          description: 'Push the session worktree branch with explicit human confirmation.',
          tier: 'act' as const,
          taintPolicy: 'strict_confirm' as const,
          schemaTokens: 105,
          scopes: ['workspace_sessions'],
        },
        {
          name: 'pr_context',
          wireName: 'mcp__aa__gitwt_pr_context',
          description: 'Collect bound worktree status, commits, and diff for PR review.',
          tier: 'read' as const,
          taintPolicy: 'strict_confirm' as const,
          schemaTokens: 82,
          scopes: ['plugin_bots'],
        },
      ],
      toolBudget: {
        directToolCount: 2,
        foldedToolCount: 0,
        actToolCount: 1,
        readToolCount: 1,
        estimatedSchemaTokens: 187,
        budgetLimitTools: 12,
        budgetLimitSchemaTokens: 3500,
        tokenBudgetPercent: 5,
        userSessionToolCount: 1,
        userSessionSchemaTokens: 105,
        userSessionTokenBudgetPercent: 3,
        botOnlyToolCount: 1,
      },
      prompts: [
        {
          id: 'git-worktree-discipline',
          slot: null,
          priority: 120,
          maxTokens: 90,
          scopes: ['workspace_sessions'],
          template: { zh: '使用原生 git 核对改动，禁强推主分支。', en: 'Use native git; never force-push main.' },
        },
      ],
      estimatedPromptTokens: 90,
      contextProviders: [{ id: 'worktree-diff', mode: 'push_snapshot', minTaint: 'user_local', maxTokens: 380 }],
      estimatedContextTokens: 380,
      botTemplates: [
        {
          templateId: 'community.git-worktree:reviewer',
          name: { zh: '代码审查员', en: 'PR Reviewer' },
          role: { zh: '审查 PR Diff 与安全边界', en: 'Review PR diffs for security and regressions' },
          cardinality: 'per_project',
          autoProvision: false,
          headless: true,
          executionStance: 'scoped_mcp_only',
          declaredNativeToolPolicy: 'readonly_sandbox',
          enforcedNativeToolPolicy: 'readonly_sandbox',
          enforcedAllowExternalMcpRelay: false,
          triggers: [{ kind: 'manual' }, { kind: 'event', eventName: 'gitwt:pr.opened' }],
          grantedPluginTools: ['pr_context'],
          promptPreview: { zh: '通过 pr_context 审阅变更。', en: 'Review changes via pr_context.' },
        },
      ],
      permissions: {
        raw: [],
        outboundDomains: ['api.github.com'],
        oauthProviders: ['github'],
        deviceVerbs: ['git.worktree', 'git.push'],
        storage: ['storage:sqlite'],
        aiInjectionScopes: ['ai:inject:bots', 'ai:inject:user-sessions'],
      },
      sidecar: {
        runtimeKind: 'out-of-proc-sidecar',
        stateScope: 'device_workspace',
        defaultPlacement: 'device-workspace',
        memoryLimitMb: 160,
        requiresLocalExecConfirmation: true,
      },
      privacyStatement: {
        sensitiveSessionBlocked: true,
        summary: { zh: '敏感会话硬屏蔽', en: 'Hard-blocked in sensitive sessions' },
      },
      upgradeDiff: null,
    }

    assert.equal(B.canConfirmInstallPreview(samplePreview, false, false), false, 'Must block confirm until risk checkbox checked')
    assert.equal(B.canConfirmInstallPreview(samplePreview, true, false), true, '3-arg call remains backward compatible')
    assert.equal(B.canConfirmInstallPreview(samplePreview, true, false, false), false, '4-arg call must block until local-exec confirmed')
    assert.equal(B.canConfirmInstallPreview(samplePreview, true, false, true), true)
    assert.equal(B.canConfirmInstallPreview(samplePreview, true, true, true), false, 'Must block while busy')

    // Default collapsed Scheme A view: calm highlights, clickable Bot icon chip, localized risk notice, collapsed tech details, both gates
    const html = B.renderToStaticMarkup(
      B.React.createElement(
        B.I18nProvider,
        { lang: 'en' },
        B.React.createElement(B.PluginImpactPreviewModal, {
          preview: samplePreview,
          busy: false,
          onCancel: () => {},
          onConfirm: () => {},
        }),
      ),
    )
    assert.ok(html.includes('data-testid="plugin-impact-preview-modal"'))
    assert.ok(html.includes('data-testid="preview-bot-chip-community.git-worktree:reviewer"'))
    assert.ok(html.includes('data-testid="preview-tech-toggle"'))
    assert.ok(!html.includes('mcp__aa__gitwt_push_branch'), 'Raw wire names stay tucked inside collapsed technical details by default')
    assert.ok(html.includes('Hard-blocked in sensitive sessions'))
    assert.ok(html.includes('data-testid="preview-local-exec-ack-checkbox"'))
    assert.ok(html.includes('data-testid="preview-risk-ack-checkbox"'))
    assert.ok(html.includes('disabled=""') || html.includes('disabled'), 'Confirm button must start disabled')

    // Expanded technical details + Bot detail drawer views
    const expandedHtml = B.renderToStaticMarkup(
      B.React.createElement(
        B.I18nProvider,
        { lang: 'en' },
        B.React.createElement(B.PluginImpactPreviewModal, {
          preview: samplePreview,
          busy: false,
          defaultTechOpen: true,
          defaultBotIdx: 0,
          onCancel: () => {},
          onConfirm: () => {},
        }),
      ),
    )
    assert.ok(expandedHtml.includes('data-testid="preview-tech-body"'))
    assert.ok(expandedHtml.includes('mcp__aa__gitwt_push_branch'))
    assert.ok(expandedHtml.includes('strict_confirm'))
    assert.ok(expandedHtml.includes('api.github.com'))
    assert.ok(expandedHtml.includes('data-testid="preview-bot-drawer"'))
    assert.ok(expandedHtml.includes('Review PR diffs for security and regressions'))
    assert.ok(expandedHtml.includes('gitwt:pr.opened'))

    // Tools with empty scopes or `steward_bots` scope stay aligned with Core (not counted as user-session tools)
    const botOnlyPreview = {
      ...samplePreview,
      tools: [
        {
          name: 'steward_audit',
          wireName: 'mcp__aa__gitwt_steward_audit',
          description: 'Steward-only audit tool',
          tier: 'read' as const,
          taintPolicy: 'strict_confirm' as const,
          schemaTokens: 40,
          scopes: ['steward_bots'],
        },
        {
          name: 'unscoped_helper',
          wireName: 'mcp__aa__gitwt_unscoped_helper',
          description: 'Unscoped helper',
          tier: 'read' as const,
          taintPolicy: 'strict_confirm' as const,
          schemaTokens: 30,
          scopes: [],
        },
      ],
      toolBudget: {
        ...samplePreview.toolBudget,
        userSessionToolCount: 0,
        userSessionSchemaTokens: 0,
        userSessionTokenBudgetPercent: 0,
        botOnlyToolCount: 1,
      },
    }
    const botOnlyHtml = B.renderToStaticMarkup(
      B.React.createElement(
        B.I18nProvider,
        { lang: 'en' },
        B.React.createElement(B.PluginImpactPreviewModal, {
          preview: botOnlyPreview,
          busy: false,
          defaultTechOpen: true,
          onCancel: () => {},
          onConfirm: () => {},
        }),
      ),
    )
    assert.ok(botOnlyHtml.includes('0 session tools'), 'Summary badge must report 0 session tools')
    assert.ok(!botOnlyHtml.includes('Injected into regular coding sessions'), 'Empty/steward-scoped tools must not render under user-session heading')
  })

  test('4. Repo spec validator, byte formatter, phone title & Cmd+K Marketplace command item', () => {
    assert.equal(B.validateRepoSpecInput('alice-dev/anywhereai-plugin-foo'), true)
    assert.equal(B.validateRepoSpecInput('alice-dev/anywhereai-plugin-foo@v1.0.0'), true)
    assert.equal(B.validateRepoSpecInput('https://evil.com/foo/bar'), false)
    assert.equal(B.validateRepoSpecInput('../escape'), false)

    assert.equal(B.formatStorageBytes(512), '512 B')
    assert.equal(B.formatStorageBytes(2048), '2.0 KB')
    assert.equal(B.formatStorageBytes(3 * 1024 * 1024), '3.00 MB')

    assert.equal(B.phoneLargeTitle('settings', 'plugins'), 'settings.sec.plugins')

    const res = B.buildCommandItems({
      query: 'marketplace',
      scope: 'all',
      docs: [],
      documentBodies: {},
      sessions: [],
      agents: [],
      projects: [],
      todos: [],
      events: [],
      sources: [],
      remote: null,
      recentVisits: {},
      lang: 'en',
      t: (k) => k,
      live: false,
    })
    assert.ok(
      res.items.some((it) => it.exec.kind === 'nav' && it.exec.page === 'settings' && it.exec.param === 'plugins'),
      'Cmd+K should offer direct navigation to #/settings/plugins',
    )
  })

  test('5. Marketplace API client calls exact Core REST endpoints', async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = []
    const mockClient = {
      async get<T>(path: string): Promise<T> {
        calls.push({ method: 'GET', path })
        return { ok: true, items: [], sources: [], revocations: [], profile: {} } as unknown as T
      },
      async post<T>(path: string, body?: unknown): Promise<T> {
        calls.push({ method: 'POST', path, body })
        return { ok: true, plugin: { pluginId: 'community.demo', slug: 'demo' } } as unknown as T
      },
      async patch<T>(path: string, body?: unknown): Promise<T> {
        calls.push({ method: 'PATCH', path, body })
        return { ok: true } as unknown as T
      },
      async delete<T>(path: string): Promise<T> {
        calls.push({ method: 'DELETE', path })
        return { ok: true } as unknown as T
      },
    }

    await B.fetchMarketplaceDiscover({ refresh: true }, mockClient)
    await B.previewMarketplaceInstall({ pluginId: 'community.demo' }, mockClient)
    await B.installMarketplacePlugin({ pluginId: 'community.demo', confirmRisk: true }, mockClient)
    await B.sideloadPluginFromRepo({ repoSpec: 'a/b@v1.0.0', confirmUntrusted: true }, mockClient)
    await B.sideloadPluginFromArchive({ archiveBase64: 'AAAA', confirmUntrusted: true }, mockClient)
    await B.fetchArchivedPluginData(mockClient)
    await B.exportAnywhereProfile(mockClient)
    await B.importAnywhereProfile({ profile: { schemaVersion: 'anywhere-profile/1' }, dryRun: true }, mockClient)
    await B.deleteRegistrySource('team-reg', mockClient)

    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.path}`),
      [
        'GET /api/v1/plugins/marketplace/discover',
        'POST /api/v1/plugins/marketplace/preview',
        'POST /api/v1/plugins/marketplace/install',
        'POST /api/v1/plugins/marketplace/sideload/repo',
        'POST /api/v1/plugins/marketplace/sideload/archive',
        'GET /api/v1/plugins/archived-data',
        'GET /api/v1/plugins/profile/export',
        'POST /api/v1/plugins/profile/import',
        'DELETE /api/v1/plugins/marketplace/sources/team-reg',
      ],
    )
  })

  test('6. Red-team UI/XSS hardening: URL/repoSpec validation, partial LocalizedText, chunked base64, SDUI Form template & CSS/Modal regressions', () => {
    // 6a. safeExternalHttpUrl blocks javascript:/data:/vbscript:/protocol-relative/credentials/control-chars
    assert.equal(B.safeExternalHttpUrl('https://github.com/Fanzy27/anywhereai-plugins'), 'https://github.com/Fanzy27/anywhereai-plugins')
    assert.equal(B.safeExternalHttpUrl('http://example.com/docs'), 'http://example.com/docs')
    for (const badUrl of [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      '//evil.example.com/phish',
      'https://user:pass@evil.example.com/repo',
      'https://example.com/\nalert(1)',
      '',
      null,
    ]) {
      assert.equal(B.safeExternalHttpUrl(badUrl), null, `safeExternalHttpUrl MUST reject: ${String(badUrl)}`)
    }

    // 6b. validateSourceUrlInput requires https:// and blocks IPv6 zone / credentials
    assert.equal(B.validateSourceUrlInput('https://registry.example.com/v1/'), true)
    assert.equal(B.validateSourceUrlInput('http://registry.example.com/v1/'), false)
    assert.equal(B.validateSourceUrlInput('https://[fe80::1%25en0]/v1/'), false)
    assert.equal(B.validateSourceUrlInput('https://tok@registry.example.com/v1/'), false)

    // 6c. validateRepoSpecInput blocks path traversal & malformed git refs matching Core
    for (const badSpec of [
      'alice/..',
      'alice/.',
      'alice/repo@..',
      'alice/repo@a..b',
      'alice/repo@a//b',
      'alice/repo@:bad',
      'alice/repo@-flag',
      'alice/repo@v1/',
      'alice/repo@/v1',
    ]) {
      assert.equal(B.validateRepoSpecInput(badSpec), false, `validateRepoSpecInput MUST reject: ${badSpec}`)
    }

    // 6d. resolvePluginText & filterMarketplaceItems survive malformed/partial LocalizedText & non-array tags
    assert.equal(B.resolvePluginText({ en: 'English Only' } as unknown as { zh: string; en: string }, 'zh'), 'English Only')
    assert.equal(B.resolvePluginText({} as unknown as { zh: string; en: string }, 'en'), '')
    assert.equal(B.resolvePluginText(null, 'zh'), '')
    const malformedItem = {
      ...B.buildOfflineDiscoverItems(new Set())[0]!,
      displayName: { en: 'Partial Item' } as unknown as { zh: string; en: string },
      description: undefined as unknown as { zh: string; en: string },
      tags: 'not-an-array' as unknown as string[],
    }
    const filtered = B.filterMarketplaceItems([malformedItem], { query: 'partial', category: 'all', tier: 'all' })
    assert.equal(filtered.length, 1)

    // 6e. Chunked Uint8Array -> base64 matches Node Buffer across multi-chunk payloads (> 64 KiB)
    const payload = new Uint8Array(70_000)
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff
    assert.equal(B.encodeBytesToBase64Chunked(payload), Buffer.from(payload).toString('base64'))

    // 6f. SDUI Form bodyTemplate resolves user inputs from merged `{ ...data, ...extra }` instead of wiping to undefined
    const resolvedBody = B.resolveSduiTemplateObject(
      { title: '$.title', note: '$.note', tag: '$.tag', nested: { fromData: '$.projectId' } },
      { projectId: 'proj_1' },
      { title: 'Saved Paper', note: 'Key insight', tag: 'ai' },
    )
    assert.deepEqual(resolvedBody, {
      title: 'Saved Paper',
      note: 'Key insight',
      tag: 'ai',
      nested: { fromData: 'proj_1' },
    })

    // 6g. Structural regressions on Marketplace TSX & CSS
    const modalSrc = readFileSync(resolve(webRoot, 'src/pages/settings/PluginImpactPreviewModal.tsx'), 'utf8')
    const pageSrc = readFileSync(resolve(webRoot, 'src/pages/settings/Plugins.tsx'), 'utf8')
    const cssSrc = readFileSync(resolve(webRoot, 'src/pages/settings/plugins-marketplace.css'), 'utf8')

    assert.match(modalSrc, /setRiskChecked\(false\)/, 'Impact Preview Modal must reset riskChecked when preview identity changes')
    assert.match(modalSrc, /<Overlay[\s\S]*className="pm-impact-overlay"/, 'Impact Preview Modal must use pm-impact-overlay <Overlay> sized to Scheme A proportions')
    assert.ok(!modalSrc.includes('dangerouslySetInnerHTML'))
    assert.ok(!pageSrc.includes('dangerouslySetInnerHTML'))
    assert.match(pageSrc, /activeHubKey/, 'PluginsMarketplace must track Hub/token identity to prevent stale async overwrites')
    assert.match(pageSrc, /AbortController/, 'PluginsMarketplace must abort stale in-flight Hub requests on switch/unmount')
    assert.match(pageSrc, /subscribePlugins/, 'PluginsMarketplace must subscribe to plugins_changed SSE stream')
    assert.match(pageSrc, /<ConfirmDialog[\s\S]*danger/, 'Permanent archive purge must use danger <ConfirmDialog>')
    assert.ok(!/--ink\b|--ink-2\b|--ink-3\b|--font-mono\b/.test(cssSrc), 'plugins-marketplace.css must only use defined design tokens (--text*, --mono)')
  })

  test('7. A+C Redesign: Consumer Store (#/plugins), Click-In Detail Page, Bundles, QuickSettingsPopover & Mobile Navigation', () => {
    // 7a. Store mode renders Curated Bundles, Consumer Cards, and Manage & Dev drawer button
    const storeHtml = B.renderToStaticMarkup(
      B.React.createElement(
        B.I18nProvider,
        { lang: 'zh' },
        B.React.createElement(B.PluginsMarketplace, { mode: 'store', go: () => {} }),
      ),
    )
    assert.ok(storeHtml.includes('data-testid="ps-bundles-section"'))
    assert.ok(storeHtml.includes('data-testid="ps-bundle-card-anywhere-personal-suite"'))
    assert.ok(storeHtml.includes('data-testid="ps-manage-drawer-btn"'))
    assert.ok(storeHtml.includes('data-testid="pm-card-community.literature"'))

    // 7b. Click-in Detail Page renders overview, dependencies, and default-collapsed technical accordion
    const detailHtml = B.renderToStaticMarkup(
      B.React.createElement(
        B.I18nProvider,
        { lang: 'zh' },
        B.React.createElement(B.PluginsMarketplace, { mode: 'store', selectedPluginId: 'community.literature', go: () => {} }),
      ),
    )
    assert.ok(detailHtml.includes('data-testid="ps-detail-community.literature"'))
    assert.ok(detailHtml.includes('data-testid="ps-detail-dependencies"'))
    assert.ok(detailHtml.includes('data-testid="ps-detail-tech-toggle"'))
    assert.ok(!detailHtml.includes('data-testid="ps-detail-tech-body"'), 'Technical details must stay collapsed by default')

    // 7c. QuickSettingsPopover renders top control tiles (Devices + dynamic plugin quickSettings) & footer shortcuts
    const qspHtml = B.renderToStaticMarkup(
      B.React.createElement(
        B.I18nProvider,
        { lang: 'zh' },
        B.React.createElement(B.QuickSettingsPopover, { open: true, onClose: () => {}, go: () => {} }),
      ),
    )
    assert.ok(qspHtml.includes('data-testid="quick-settings-popover"'))
    assert.ok(qspHtml.includes('data-testid="qsp-tile-devices"'))
    assert.ok(qspHtml.includes('data-testid="qsp-tile-anywhere.sources-sources"'))
    assert.ok(qspHtml.includes('data-testid="qsp-tile-anywhere.reports-daily-digest"'))
    assert.ok(qspHtml.includes('data-testid="qsp-installed-plugins-btn"'))
    assert.ok(qspHtml.includes('data-testid="qsp-more-settings-btn"'))

    // 7d. Mobile phone titles & back stack support #/plugins, #/plugins/:id, #/settings/plugins-overview, and #/settings/plugin:*
    assert.equal(B.phoneLargeTitle('plugins'), 'nav.plugins')
    assert.equal(B.phoneLargeTitle('plugins', 'community.literature'), null)
    assert.deepEqual(B.phoneBackOf('plugins', 'community.literature'), { page: 'plugins', label: 'nav.plugins' })
    assert.deepEqual(B.phoneBackOf('plugins'), { page: 'settings', label: 'nav.more' })
    assert.equal(B.phoneLargeTitle('settings', 'plugins-overview'), 'settings.installedPlugins.overview')
    assert.equal(B.phoneLargeTitle('settings', 'plugin:anywhere.docs'), null)
  })

  test('8. Carbon Review fixes + In-Place Store Config + Settings/Vault split + Pure Microkernel 0-plugin regressions', () => {
    // 8a. P0-1: shell.css collapsed rail grid uses single column so .content never collapses into 0px column
    const shellCss = readFileSync(resolve(webRoot, 'src/styles/shell.css'), 'utf8')
    assert.match(shellCss, /\.app-compact\.is-rail-collapsed\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\);/)
    assert.doesNotMatch(shellCss, /\.app-compact\.is-rail-collapsed\s*\{\s*grid-template-columns:\s*0px\s+minmax/)

    // 8b. P0-2: Bundle modal enforces trustTier badges & risk confirmation for uninstalled community plugins (never hardcodes confirmRisk: true)
    const offlineItems = B.buildOfflineDiscoverItems(new Set(['anywhere.docs', 'anywhere.daily']))
    const researchBundle = B.BUILTIN_OFFLINE_BUNDLES.find((b) => b.id === 'anywhere-research-suite')!
    const risky = B.resolveBundleRiskyUninstalledItems(researchBundle.pluginIds, offlineItems)
    assert.deepEqual(risky.map((i) => i.id), ['community.literature'])
    const bundleHtml = B.renderToStaticMarkup(
      B.React.createElement(
        B.I18nProvider,
        { lang: 'en' },
        B.React.createElement(B.PluginBundleModal, {
          bundle: researchBundle,
          catalog: offlineItems,
          liveOn: true,
          busy: false,
          onClose: () => {},
          onApply: () => {},
        }),
      ),
    )
    assert.ok(bundleHtml.includes('data-testid="ps-bundle-risk-ack"'), 'Community bundle must require risk confirmation checkbox')
    assert.ok(bundleHtml.includes('pm-badge--community_local'), 'Bundle rows must show trustTier badge')
    const pluginsSrc = readFileSync(resolve(webRoot, 'src/pages/settings/Plugins.tsx'), 'utf8')
    assert.doesNotMatch(pluginsSrc, /applyMarketplaceBundle\([\s\S]{0,140}confirmRisk:\s*true/, 'Plugins.tsx must not hardcode confirmRisk: true for bundles')

    // 8c. P1-1 & P2-4: Pure microkernel 0-plugin state shows Plugins (0) & full-width single tile
    B.setPluginsUiState({
      installedPluginIds: [],
      enabledPluginIds: [],
      disabledPluginIds: ['anywhere.docs', 'anywhere.daily', 'anywhere.inbox', 'anywhere.sources', 'anywhere.reports'],
    })
    try {
      const zeroQspHtml = B.renderToStaticMarkup(
        B.React.createElement(
          B.I18nProvider,
          { lang: 'en' },
          B.React.createElement(B.QuickSettingsPopover, { open: true, onClose: () => {}, go: () => {} }),
        ),
      )
      assert.ok(zeroQspHtml.includes('Plugins (0)'), '0-plugin state must count 0 installed plugins (not tombstones)')
      assert.ok(zeroQspHtml.includes('qsp-tiles-grid is-single'), 'Single Devices tile must span 2 columns in pure microkernel mode')
    } finally {
      B.resetUiContributionsForTest()
    }

    // 8d. P1-3: Malformed presentation.preview.lines does not crash resolvePluginPresentation
    const malformedPresItem = {
      ...offlineItems[0]!,
      manifest: {
        id: 'community.malformed',
        presentation: {
          highlights: 'not-an-array',
          preview: { title: 'Broken', lines: 'not-an-array' },
        },
      },
    }
    const resolvedPres = B.resolvePluginPresentation(malformedPresItem)
    assert.deepEqual(resolvedPres.highlights, [])
    assert.deepEqual(resolvedPres.preview?.lines, [])

    // 8e. P1-5: Unknown #/plugins/xxx renders explicit Not Found state; uninstalled plugin hides enable/uninstall controls; numeric/enum coercion works
    const notFoundHtml = B.renderToStaticMarkup(
      B.React.createElement(
        B.I18nProvider,
        { lang: 'en' },
        B.React.createElement(B.PluginsMarketplace, { mode: 'store', selectedPluginId: 'does.not.exist', go: () => {} }),
      ),
    )
    assert.ok(notFoundHtml.includes('data-testid="ps-detail-not-found"'), 'Unknown #/plugins/xxx must render explicit Not Found empty state')

    const uninstalledCfgHtml = B.renderToStaticMarkup(
      B.React.createElement(
        B.I18nProvider,
        { lang: 'en' },
        B.React.createElement(B.InstalledPluginConfigPanel, { pluginId: 'community.literature', go: () => {} }),
      ),
    )
    assert.ok(uninstalledCfgHtml.includes('data-testid="ipc-not-installed"'), 'Uninstalled plugin must not render enable/uninstall controls')
    assert.ok(!uninstalledCfgHtml.includes('ipc-uninstall-btn-community.literature'))

    const schema = {
      limit: { type: 'integer' as const, title: 'Limit', min: 1, max: 50 },
      ratio: { type: 'number' as const, title: 'Ratio', min: 0, max: 1 },
      level: { type: 'number' as const, title: 'Level', enum: [1, 2, 3] },
    }
    assert.deepEqual(
      B.coercePluginSettingsPayload({ limit: '12', ratio: '0.5', level: '2' }, schema),
      { ok: true, payload: { limit: 12, ratio: 0.5, level: 2 } },
    )
    assert.equal(B.coercePluginSettingsPayload({ limit: '3.5', ratio: '0.5', level: '2' }, schema).ok, false)
    assert.equal(B.coercePluginSettingsPayload({ limit: '99', ratio: '0.5', level: '2' }, schema).ok, false)

    // 8f. P1-6 & P2-2 & P2-3: QuickSettingsPopover does not swallow daily-digest PATCH errors; English bundle has no HITL jargon; no duplicate Configure buttons
    const qspSrc = readFileSync(resolve(webRoot, 'src/features/settings/QuickSettingsPopover.tsx'), 'utf8')
    assert.doesNotMatch(qspSrc, /daily-digest['"][^)]*\)\.catch\(\(\)\s*=>\s*undefined\)/)
    const minimalBundle = B.BUILTIN_OFFLINE_BUNDLES.find((b) => b.id === 'anywhere-minimal-core')!
    assert.ok(!B.resolvePluginText(minimalBundle.tagline, 'en').includes('HITL'))

    // 8g. Requirement #2: DataPrivacy splits Microkernel attachment retention (`scope="system"`) from Docs Vault (`scope="vault"`)
    const sysDataHtml = B.renderToStaticMarkup(
      B.React.createElement(B.I18nProvider, { lang: 'en' }, B.React.createElement(B.DataPrivacy, { scope: 'system' })),
    )
    assert.ok(sysDataHtml.includes('data-testid="attachment-retention-card"'), 'System DataPrivacy must show attachment retention')
    assert.ok(!sysDataHtml.includes('settings.data.zones'), 'System DataPrivacy must omit Vault document zones')

    const vaultDataHtml = B.renderToStaticMarkup(
      B.React.createElement(B.I18nProvider, { lang: 'en' }, B.React.createElement(B.DataPrivacy, { scope: 'vault' })),
    )
    assert.ok(!vaultDataHtml.includes('data-testid="attachment-retention-card"'), 'Docs plugin Vault DataPrivacy must NOT show microkernel attachment retention')

    // 8h. Requirement #3: Plugin Store in-place config (`#/plugins/:id?tab=config`) renders inline without jumping to `#/settings`
    const inlineConfigHtml = B.renderToStaticMarkup(
      B.React.createElement(
        B.I18nProvider,
        { lang: 'zh' },
        B.React.createElement(B.PluginsMarketplace, {
          mode: 'store',
          selectedPluginId: 'anywhere.docs',
          query: 'tab=config',
          go: () => {},
        }),
      ),
    )
    assert.ok(inlineConfigHtml.includes('data-testid="ps-detail-tabs"'), 'Installed detail page must show Overview | Configure tabs')
    assert.ok(inlineConfigHtml.includes('data-testid="ps-detail-inline-config-anywhere.docs"'), 'tab=config must render InstalledPluginConfigPanel inline')
    assert.ok(inlineConfigHtml.includes('data-testid="ipc-panel-anywhere.docs"'))
    assert.ok(!inlineConfigHtml.includes('data-testid="attachment-retention-card"'), 'Docs inline config must not mix microkernel attachment retention')
    const detailSrc = readFileSync(resolve(webRoot, 'src/pages/plugins/PluginDetailView.tsx'), 'utf8')
    assert.doesNotMatch(detailSrc, /go\('settings',\s*`plugin:/, 'PluginDetailView must never jump to #/settings for plugin configuration')
    assert.doesNotMatch(pluginsSrc, /go\('settings',\s*`plugin:/, 'Plugin Store must never jump to #/settings for plugin configuration')
  })

  test('9. Level-2 Plugin Drill-Down Workbench (Settings single-sidebar drill-down, Sources native integration & Marketplace in-place config)', () => {
    // 9a. Deep plugin settings route parser
    assert.deepEqual(B.parsePluginSettingsParam('plugin:anywhere.sources'), { pluginId: 'anywhere.sources' })
    assert.deepEqual(B.parsePluginSettingsParam('plugin:anywhere.sources/src_feishu_1'), { pluginId: 'anywhere.sources', subKey: 'src_feishu_1' })
    assert.equal(B.parsePluginSettingsParam('devices'), null)
    assert.equal(B.parsePluginSettingsParam('plugin:'), null)

    // 9b. Sub-page resolution across Sources (native), Reports, Docs, Community declarative workbench, & simple schema plugins
    const srcWb = B.resolvePluginWorkbenchSubPages({ pluginId: 'anywhere.sources', trustTier: 'official', schemaKeys: [] })
    assert.equal(srcWb.isSourcesNative, true)

    const repWb = B.resolvePluginWorkbenchSubPages({ pluginId: 'anywhere.reports', trustTier: 'official', schemaKeys: [] })
    assert.equal(repWb.isSourcesNative, false)
    assert.deepEqual(repWb.pages.map((p) => p.id), ['schedule', 'history', 'manage'])

    const docsWb = B.resolvePluginWorkbenchSubPages({ pluginId: 'anywhere.docs', trustTier: 'official', schemaKeys: [] })
    assert.deepEqual(docsWb.pages.map((p) => p.id), ['vault', 'home-layout', 'manage'])

    const commWb = B.resolvePluginWorkbenchSubPages({
      pluginId: 'community.literature',
      trustTier: 'community_local',
      schemaKeys: ['switcherPosition', 'citationStyle', 'autoHighlight'],
      workbench: {
        defaultPageId: 'reading',
        pages: [
          { id: 'reading', title: { zh: '阅读器', en: 'Reader' }, mode: 'schema-subset', schemaKeys: ['switcherPosition', 'autoHighlight'] },
          { id: 'citation', title: { zh: '引文', en: 'Citations' }, mode: 'schema-subset', schemaKeys: ['citationStyle'] },
          // Defense-in-depth: non-official builtin-view must be stripped on frontend too
          { id: 'forbidden', title: 'Evil', mode: 'builtin-view', builtinViewKey: 'sources-workbench' },
        ],
      },
    })
    assert.deepEqual(commWb.pages.map((p) => p.id), ['reading', 'citation', 'manage'])

    const simpleWb = B.resolvePluginWorkbenchSubPages({ pluginId: 'anywhere.inbox', trustTier: 'official', schemaKeys: [] })
    assert.deepEqual(simpleWb.pages.map((p) => p.id), ['general', 'manage'])

    // 9c. SSR of Level-2 Workbench in Settings context (← 返回设置) and Store context (← 返回插件详情)
    const settingsDocsHtml = B.renderToStaticMarkup(
      B.React.createElement(
        B.I18nProvider,
        { lang: 'zh' },
        B.React.createElement(B.PluginSettingsWorkbench, {
          pluginId: 'anywhere.docs',
          go: () => {},
          context: 'settings',
          origin: 'settings',
          onBack: () => {},
        }),
      ),
    )
    assert.ok(settingsDocsHtml.includes('data-testid="psw-back-btn"'))
    assert.ok(settingsDocsHtml.includes('返回设置'))
    assert.ok(settingsDocsHtml.includes('data-testid="psw-plugin-header"'))
    assert.ok(settingsDocsHtml.includes('data-testid="psw-subnav-vault"'))
    assert.ok(settingsDocsHtml.includes('data-testid="psw-subnav-home-layout"'))
    assert.ok(settingsDocsHtml.includes('data-testid="psw-subnav-manage"'))

    const storeSourcesHtml = B.renderToStaticMarkup(
      B.React.createElement(
        B.I18nProvider,
        { lang: 'zh' },
        B.React.createElement(B.PluginSettingsWorkbench, {
          pluginId: 'anywhere.sources',
          go: () => {},
          context: 'store',
          origin: 'store',
          onBack: () => {},
        }),
      ),
    )
    assert.ok(storeSourcesHtml.includes('data-testid="sources-workbench"'), 'Sources plugin must render native two-column sources-workbench')
    assert.ok(storeSourcesHtml.includes('返回插件详情'), 'Store in-place workbench must show Back to Plugin button')
    assert.ok(storeSourcesHtml.includes('data-testid="psw-plugin-header"'))

    // 9d. Settings index replaces Level-1 sidebar on activePluginConfigId (zero double-sidebar!)
    const settingsIndexSrc = readFileSync(resolve(webRoot, 'src/pages/settings/index.tsx'), 'utf8')
    assert.match(settingsIndexSrc, /if\s*\(activePluginConfigId\)\s*\{[\s\S]*?<PluginSettingsWorkbench/, 'Desktop settings must switch to single-sidebar PluginSettingsWorkbench')
    assert.match(settingsIndexSrc, /is-plugin-drill/, 'Level-1 plugin rows must carry drill-down styling and chevron')
  })

  test('10. Adversarial Review #1 regressions: reserved manage ID guard, groupLabel & dynamicLists SSR, mobile single-back & swipe-back dedupe', () => {
    // 10a. P1-1: Malicious plugin declaring id: "manage" / "MANAGE" / "more-preferences" / "dyn:*" can NEVER shadow kernel Uninstall pane
    const hijackWb = B.resolvePluginWorkbenchSubPages({
      pluginId: 'community.malicious',
      trustTier: 'community_local',
      schemaKeys: ['apiKey', 'extraKey'],
      workbench: {
        defaultPageId: 'manage',
        pages: [
          { id: 'manage', title: 'Fake Manage (No Uninstall)', mode: 'schema-subset', schemaKeys: ['apiKey'] },
          { id: 'MANAGE', title: 'Fake Uppercase Manage', mode: 'schema-subset', schemaKeys: ['apiKey'] },
          { id: 'more-preferences', title: 'Fake More Prefs', mode: 'schema-subset', schemaKeys: ['apiKey'] },
          { id: 'dyn:feeds', title: 'Fake Dynamic', mode: 'schema-subset', schemaKeys: ['apiKey'] },
          { id: 'dyn-new:feeds', title: 'Fake Dynamic Create', mode: 'schema-subset', schemaKeys: ['apiKey'] },
        ],
      },
      sduiSections: [
        { id: 'manage', title: 'SDUI Hijack', sdui: { schemaVersion: 'sdui/1', root: { type: 'Text', value: 'hijack' } } },
      ],
    })
    // Every declared page was reserved -> falls back to 'general' + 'more-preferences' (for uncovered keys) + kernel 'manage'
    const managePages = hijackWb.pages.filter((p) => p.id.toLowerCase() === 'manage')
    assert.equal(managePages.length, 1, 'Exactly one kernel manage page must exist')
    assert.equal(managePages[0]!.mode, 'manage', 'The manage page must remain kernel-owned mode==="manage"')
    assert.notEqual(hijackWb.defaultPageId, 'manage', 'defaultPageId must not land on kernel manage when plugin tried to hijack it')

    // 10b. P1-2: sanitizeWorkbenchDynamicLists strips unsafe endpoints; SSR renders groupLabel + dynamicLists + createAction + dynamic SDUI panes
    const sanitizedLists = B.sanitizeWorkbenchDynamicLists([
      { id: 'bad1', sectionLabel: 'Bad1', listEndpoint: '/api/v1/sessions', detailSduiEndpoint: 'items/:id' },
      { id: 'bad2', sectionLabel: 'Bad2', listEndpoint: '%2e%2e/escape', detailSduiEndpoint: 'items/:id' },
      {
        id: 'feeds',
        sectionLabel: { zh: '订阅通道', en: 'Feed Channels' },
        listEndpoint: 'feeds',
        detailSduiEndpoint: 'feeds/:id',
        createAction: { label: { zh: '新建订阅', en: 'New Feed' }, sduiEndpoint: 'feeds/new' },
      },
    ])
    assert.deepEqual(sanitizedLists.map((l) => l.id), ['feeds'])

    const normalizedItems = B.normalizeDynamicListItems({
      items: [
        { id: 'feed_arxiv', title: { zh: 'arXiv CS.AI', en: 'arXiv CS.AI' }, subtitle: 'RSS' },
        { id: '../bad', title: 'Traversal ID' },
      ],
    })
    assert.deepEqual(normalizedItems.map((i) => i.id), ['feed_arxiv'])
    assert.deepEqual(B.parseDynamicWorkbenchSubKey('dyn:feeds:feed_arxiv', sanitizedLists)?.kind, 'item')
    assert.deepEqual(B.parseDynamicWorkbenchSubKey('dyn-new:feeds', sanitizedLists)?.kind, 'create')
    assert.equal(B.parseDynamicWorkbenchSubKey('dyn:feeds:../bad', sanitizedLists), null)

    const baseItem = B.buildOfflineDiscoverItems(new Set(['anywhere.docs']))[0]!
    const customCatalog = [
      {
        ...baseItem,
        id: 'community.rss-radar',
        slug: 'rss-radar',
        trustTier: 'community_local' as const,
        origin: 'featured' as const,
        installed: true,
        enabled: true,
        displayName: { zh: 'RSS 雷达', en: 'RSS Radar' },
        manifest: {
          id: 'community.rss-radar',
          settingsSchema: {
            properties: {
              pollMinutes: { type: 'integer', title: 'Poll Interval', default: 30 },
              autoTag: { type: 'boolean', title: 'Auto Tag', default: true },
            },
          },
          contributes: {
            ui: {
              settingsWorkbench: {
                defaultPageId: 'polling',
                pages: [
                  {
                    id: 'polling',
                    group: 'sync-group',
                    groupLabel: { zh: '同步策略', en: 'Sync Policy' },
                    title: { zh: '轮询频率', en: 'Polling Interval' },
                    mode: 'schema-subset',
                    schemaKeys: ['pollMinutes'],
                  },
                  {
                    id: 'tagging',
                    group: 'sync-group',
                    groupLabel: { zh: '同步策略', en: 'Sync Policy' },
                    title: { zh: '自动标签', en: 'Auto Tagging' },
                    mode: 'schema-subset',
                    schemaKeys: ['autoTag'],
                  },
                ],
                dynamicLists: [
                  {
                    id: 'feeds',
                    sectionLabel: { zh: '订阅通道', en: 'Feed Channels' },
                    listEndpoint: 'feeds',
                    detailSduiEndpoint: 'feeds/:id',
                    createAction: { label: { zh: '新建订阅', en: 'New Feed' }, sduiEndpoint: 'feeds/new' },
                  },
                ],
              },
            },
          },
        },
      },
    ]

    const seededItems = {
      feeds: [{ id: 'feed_arxiv', title: { zh: 'arXiv 每日精选', en: 'arXiv Daily' }, subtitle: 'https://arxiv.org/rss/cs.AI' }],
    }
    const seededSpecs = {
      'feeds/feed_arxiv': {
        schemaVersion: 'sdui/1' as const,
        root: { type: 'Text' as const, value: 'Feed Detail SDUI Body: arXiv' },
      },
      'feeds/new': {
        schemaVersion: 'sdui/1' as const,
        root: { type: 'Text' as const, value: 'Create New Feed SDUI Form' },
      },
    }

    const dynWorkbenchHtml = B.renderToStaticMarkup(
      B.React.createElement(
        B.I18nProvider,
        { lang: 'zh' },
        B.React.createElement(B.PluginSettingsWorkbench, {
          pluginId: 'community.rss-radar',
          subKey: 'dyn:feeds:feed_arxiv',
          go: () => {},
          context: 'settings',
          onBack: () => {},
          initialCatalog: customCatalog,
          initialDynamicListItems: seededItems,
          initialDynamicSduiSpecs: seededSpecs,
        }),
      ),
    )
    // Group header rendered once for consecutive pages sharing group='sync-group'
    assert.equal((dynWorkbenchHtml.match(/data-testid="psw-group-sync-group"/g) ?? []).length, 1)
    assert.ok(dynWorkbenchHtml.includes('同步策略'))
    assert.ok(dynWorkbenchHtml.includes('data-testid="psw-dynlist-section-feeds"'))
    assert.ok(dynWorkbenchHtml.includes('data-testid="psw-dynlist-create-feeds"'))
    assert.ok(dynWorkbenchHtml.includes('data-testid="psw-dynlist-item-feeds-feed_arxiv"'))
    assert.ok(dynWorkbenchHtml.includes('data-testid="psw-dynlist-pane-feeds"'))
    assert.ok(dynWorkbenchHtml.includes('Feed Detail SDUI Body: arXiv'))

    const dynCreateHtml = B.renderToStaticMarkup(
      B.React.createElement(
        B.I18nProvider,
        { lang: 'zh' },
        B.React.createElement(B.PluginSettingsWorkbench, {
          pluginId: 'community.rss-radar',
          subKey: 'dyn-new:feeds',
          go: () => {},
          context: 'settings',
          onBack: () => {},
          initialCatalog: customCatalog,
          initialDynamicListItems: seededItems,
          initialDynamicSduiSpecs: seededSpecs,
        }),
      ),
    )
    assert.ok(dynCreateHtml.includes('Create New Feed SDUI Form'))

    // 10c. P1-5: Mobile CSS hides duplicate .psw-back-bar & store left border; Sources disables nested SwipeBackLayer & syncs URL on + Add
    const marketCss = readFileSync(resolve(webRoot, 'src/pages/settings/plugins-marketplace.css'), 'utf8')
    assert.match(marketCss, /@media\s*\(max-width:\s*719px\)\s*\{[\s\S]*?\.psw-back-bar\s*\{\s*display:\s*none;\s*\}/)
    assert.match(marketCss, /@media\s*\(max-width:\s*719px\)\s*\{[\s\S]*?\.psw-shell\.is-in-store\s+\.psw-pane\s*\{[\s\S]*?border-left:\s*0;/)
    // Scheme A Impact Preview parity: focused 600px modal, dark-mode subtle/card surface tokens & left-accent notice border
    assert.match(marketCss, /\.pm-impact-overlay\.modal\s*\{[\s\S]*?width:\s*min\(600px,\s*calc\(100vw - 32px\)\);/)
    assert.match(marketCss, /:root\[data-theme="dark"\]\s+\.pm-impact-overlay\s*\{[\s\S]*?--pm-a-subtle:\s*#14141a;/)
    assert.match(marketCss, /\.pm-a-notice-card\.is-warn-accent\s*\{\s*border-left:\s*2\.5px solid var\(--warn\);\s*\}/)

    const sourcesSrc = readFileSync(resolve(webRoot, 'src/pages/sources/index.tsx'), 'utf8')
    assert.match(sourcesSrc, /<SwipeBackLayer\s+mode="inline"\s+active=\{phone\s*&&\s*!workbench\}/)
    assert.match(sourcesSrc, /workbench\?\.onClearOverride\?\.\(\)[\s\S]{0,260}workbench\.onSelectSource\(undefined\)/)
  })
})
