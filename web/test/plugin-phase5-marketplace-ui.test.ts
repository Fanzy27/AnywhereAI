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
  buildOfflineDiscoverItems: typeof import('../src/pages/settings/pluginMarketplaceModel.ts').buildOfflineDiscoverItems
  filterMarketplaceItems: typeof import('../src/pages/settings/pluginMarketplaceModel.ts').filterMarketplaceItems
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
        export {
          buildOfflineDiscoverItems,
          filterMarketplaceItems,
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
            contents: `export const useStore = () => ({ toast: () => {}, setCommandOpen: () => {} })`,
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
      'community.orca-git',
      'community.literature',
    ]) {
      assert.ok(ids.has(id), `Expected offline catalog to include ${id}`)
    }

    const devOnly = B.filterMarketplaceItems(items, { query: '', category: 'devtools', tier: 'all' })
    assert.deepEqual(devOnly.map((i) => i.id), ['community.orca-git'])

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
      assert.ok(html.includes('data-testid="pm-card-community.orca-git"'))
      assert.ok(html.includes('data-testid="pm-card-community.literature"'))
    }
  })

  test('3. AI-Native Pre-Install Impact Preview Card renders tools/budget/bots/privacy and enforces risk confirmation gate', () => {
    const samplePreview = {
      pluginId: 'community.orca-git',
      slug: 'orcagit',
      version: '1.0.0',
      displayName: { zh: 'Orca Git', en: 'Orca Git' },
      description: { zh: 'Worktree 工作流', en: 'Worktree DevOps' },
      trustTier: 'community_local' as const,
      capabilityTier: 'high_risk_human_gate' as const,
      origin: 'registry' as const,
      requiresRiskConfirmation: true,
      riskWarnings: ['High-capability plugin'],
      tools: [
        {
          name: 'create_pr',
          wireName: 'mcp__aa__orcagit_create_pr',
          tier: 'act' as const,
          taintPolicy: 'strict_confirm' as const,
          schemaTokens: 210,
          scopes: ['workspace_sessions'],
        },
      ],
      toolBudget: {
        directToolCount: 1,
        foldedToolCount: 0,
        actToolCount: 1,
        readToolCount: 0,
        estimatedSchemaTokens: 210,
        budgetLimitTools: 12,
        budgetLimitSchemaTokens: 3500,
        tokenBudgetPercent: 6,
      },
      prompts: [{ id: 'git-discipline', slot: null, priority: 120, maxTokens: 180, scopes: ['workspace_sessions'] }],
      estimatedPromptTokens: 180,
      contextProviders: [{ id: 'worktree-diff', mode: 'push_snapshot', minTaint: 'user_local', maxTokens: 380 }],
      estimatedContextTokens: 380,
      botTemplates: [
        {
          templateId: 'community.orca-git:reviewer',
          name: { zh: '代码审查员', en: 'PR Reviewer' },
          cardinality: 'per_project',
          headless: true,
          declaredNativeToolPolicy: 'readonly_sandbox',
          enforcedNativeToolPolicy: 'readonly_sandbox',
          enforcedAllowExternalMcpRelay: false,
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
    assert.equal(B.canConfirmInstallPreview(samplePreview, true, false), true)
    assert.equal(B.canConfirmInstallPreview(samplePreview, true, true), false, 'Must block while busy')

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
    assert.ok(html.includes('mcp__aa__orcagit_create_pr'))
    assert.ok(html.includes('strict_confirm'))
    assert.ok(html.includes('api.github.com'))
    assert.ok(html.includes('Hard-blocked in sensitive sessions'))
    assert.ok(html.includes('data-testid="preview-risk-ack-checkbox"'))
    assert.ok(html.includes('disabled=""') || html.includes('disabled'), 'Confirm button must start disabled')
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
    assert.match(modalSrc, /<Overlay[\s\S]*wide/, 'Impact Preview Modal must use wide <Overlay> without clipped fixed-width wrapper')
    assert.ok(!modalSrc.includes('dangerouslySetInnerHTML'))
    assert.ok(!pageSrc.includes('dangerouslySetInnerHTML'))
    assert.match(pageSrc, /activeHubKey/, 'PluginsMarketplace must track Hub/token identity to prevent stale async overwrites')
    assert.match(pageSrc, /AbortController/, 'PluginsMarketplace must abort stale in-flight Hub requests on switch/unmount')
    assert.match(pageSrc, /subscribePlugins/, 'PluginsMarketplace must subscribe to plugins_changed SSE stream')
    assert.match(pageSrc, /<ConfirmDialog[\s\S]*danger/, 'Permanent archive purge must use danger <ConfirmDialog>')
    assert.ok(!/--ink\b|--ink-2\b|--ink-3\b|--font-mono\b/.test(cssSrc), 'plugins-marketplace.css must only use defined design tokens (--text*, --mono)')
  })
})
