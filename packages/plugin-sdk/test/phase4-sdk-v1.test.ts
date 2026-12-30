import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PLUGIN_API_VERSION,
  PLUGIN_MIGRATION_JSON_SCHEMA,
  PLUGIN_SDK_VERSION,
  MAX_PLUGIN_MIGRATION_BYTES,
  defineMigration,
  definePlugin,
  defineStarterPrompt,
  resolveEffectiveCodeWritePolicy,
  validatePluginManifest,
  validatePluginMigrationContract,
  validateStarterPromptContribution,
} from '../src/index.ts'

const here = dirname(fileURLToPath(import.meta.url))
const sdkRoot = resolve(here, '..')

describe('0.2.0 Phase 4: @anywhereai/plugin-sdk v1.0.0 frozen contract & Phase 4 builders/validators', () => {
  test('package version and frozen SDK/API constants are pinned to v1.0.0 / 1.0', () => {
    const pkg = JSON.parse(readFileSync(resolve(sdkRoot, 'package.json'), 'utf8')) as { version: string }
    assert.equal(pkg.version, '1.0.0')
    assert.equal(PLUGIN_SDK_VERSION, '1.0.0')
    assert.equal(PLUGIN_API_VERSION, '1.0')
    assert.equal(Object.isFrozen(PLUGIN_MIGRATION_JSON_SCHEMA), true)
    assert.equal(PLUGIN_MIGRATION_JSON_SCHEMA.type, 'object')
  })

  test('definePlugin + defineMigration + defineStarterPrompt validate a full v1.0 manifest', () => {
    const migration = defineMigration({
      schemaVersion: 2,
      export: 'notes.export',
      import: 'notes.import',
      fullResyncMethod: 'notes.fullResync',
      dependsOn: ['anywhere.docs'],
      maxPayloadBytes: 2 * 1024 * 1024,
    })
    const starter = defineStarterPrompt({
      id: 'create_note',
      title: { zh: '新建研究笔记', en: 'Create research note' },
      subtitle: { zh: '快速记录一条结构化笔记', en: 'Capture a structured note' },
      promptText: { zh: '帮我新建一条研究笔记', en: 'Help me create a research note' },
      icon: 'notebook',
      order: 40,
    })
    const plugin = definePlugin({
      trustTier: 'community_local',
      manifest: {
        id: 'community.research-notes',
        slug: 'rnotes',
        version: '1.0.0',
        pluginApiVersion: '1.0',
        displayName: { zh: '研究笔记', en: 'Research Notes' },
        description: { zh: '示例 1.0 插件', en: 'Sample 1.0 plugin' },
        author: { name: 'Community' },
        license: 'Apache-2.0',
        icon: 'notebook',
        engines: { anywhereai: '>=0.2.0-0', protocolFeatures: ['plugins.v1', 'bot.templates.v1'] },
        runtime: {
          core: { kind: 'out-of-proc-sidecar', stateScope: 'hub_singleton', transport: 'stdio' },
          web: { tier: 'sdui' },
          deviceNode: { kind: 'out-of-proc-sidecar', platforms: ['macos', 'linux', 'windows'] },
        },
        permissions: ['storage:kv', 'routes:http'],
        contributes: {
          ui: {
            starterPrompts: [starter],
          },
        },
        migration,
      },
    })
    assert.equal(plugin.manifest.pluginApiVersion, '1.0')
    assert.equal(plugin.manifest.migration?.export, 'notes.export')
    assert.equal(plugin.manifest.contributes.ui?.starterPrompts?.[0]?.id, 'create_note')
  })

  test('validatePluginMigrationContract accepts canonical aliases and rejects dangerous/oversized contracts', () => {
    const ok1 = validatePluginMigrationContract({
      schemaVersion: 1,
      exportMethod: 'a.export',
      importMethod: 'a.import',
      fullResyncMethod: 'a.resync',
    })
    assert.equal(ok1.ok, true)
    if (ok1.ok) {
      assert.equal(ok1.contract.exportMethod, 'a.export')
      assert.equal(ok1.contract.importMethod, 'a.import')
      assert.equal(ok1.contract.fullResyncMethod, 'a.resync')
    }

    // Missing import method
    const missingImport = validatePluginMigrationContract({ export: 'a.export' })
    assert.equal(missingImport.ok, false)

    // Oversized payload cap
    const oversized = validatePluginMigrationContract({
      export: 'a.export',
      import: 'a.import',
      maxPayloadBytes: MAX_PLUGIN_MIGRATION_BYTES + 1,
    })
    assert.equal(oversized.ok, false)

    // Unsafe method name (traversal / command injection)
    const badMethod = validatePluginMigrationContract({
      export: '../evil;rm',
      import: 'a.import',
    })
    assert.equal(badMethod.ok, false)

    // Prototype pollution key
    const protoPolluted = JSON.parse('{"export":"a.export","import":"a.import","__proto__":{"pwn":true}}')
    const protoRes = validatePluginMigrationContract(protoPolluted)
    assert.equal(protoRes.ok, false)
  })

  test('validateStarterPromptContribution blocks unsafe navigate routes and control characters', () => {
    const badRoute = validateStarterPromptContribution({
      id: 'xss_card',
      title: 'Click me',
      subtitle: 'Unsafe',
      promptText: 'Run',
      actionKind: 'navigate',
      route: 'javascript:alert(1)',
    })
    assert.equal(badRoute.ok, false)

    const badCtrl = validateStarterPromptContribution({
      id: 'ctrl_card',
      title: 'Bad\u0000Title',
      subtitle: 'Sub',
      promptText: 'Run',
    })
    assert.equal(badCtrl.ok, false)

    assert.throws(() => {
      validatePluginManifest({
        id: 'community.bad-mig',
        slug: 'badmig',
        version: '1.0.0',
        pluginApiVersion: '1.0',
        displayName: 'Bad',
        description: 'Bad',
        author: { name: 'Tester' },
        license: 'MIT',
        engines: { anywhereai: '>=0.2.0-0' },
        runtime: { core: { kind: 'none' } },
        permissions: [],
        contributes: {},
        migration: { export: 'only_export' } as unknown as { export: string; import: string },
      })
    })
  })

  test('resolveEffectiveCodeWritePolicy enforces strict vault_only -> read_only security floor', () => {
    assert.equal(resolveEffectiveCodeWritePolicy('vault_only', true), 'vault_only')
    assert.equal(resolveEffectiveCodeWritePolicy('vault_only', false), 'read_only')
    assert.equal(resolveEffectiveCodeWritePolicy('repo_markdown', false), 'repo_markdown')
    assert.equal(resolveEffectiveCodeWritePolicy('project_code', false), 'project_code')
    assert.equal(resolveEffectiveCodeWritePolicy('read_only', true), 'read_only')
  })

  test('validatePluginManifest blocks builtin self-escalation, anywhere.* spoof, wildcard outbound for community, and validates flagship 1.0 manifests', () => {
    const baseManifest = {
      id: 'community.redteam-test',
      slug: 'rttest',
      version: '1.0.0',
      pluginApiVersion: '1.0' as const,
      displayName: 'RT Test',
      description: 'Red-team validation test',
      author: { name: 'Tester' },
      license: 'Apache-2.0',
      engines: { anywhereai: '>=0.2.0-0' },
      runtime: { core: { kind: 'none' as const } },
      permissions: ['storage:kv' as const],
      contributes: {},
    }

    // 1. Untrusted manifest cannot self-escalate to official via distribution.builtin: true
    assert.throws(() => {
      definePlugin({
        manifest: { ...baseManifest, distribution: { builtin: true, category: 'devtools' } },
      })
    }, /builtin|official/i)

    // 2. Non-official plugin cannot claim reserved anywhere.* namespace
    assert.throws(() => {
      validatePluginManifest({ ...baseManifest, id: 'anywhere.evil' }, { trustTier: 'community_local' })
    }, /anywhere\.\*/)

    // 3. Community plugin cannot declare wildcard '*' outbound domain, while official can
    assert.throws(() => {
      validatePluginManifest(
        { ...baseManifest, permissions: [{ kind: 'network:outbound', domains: ['*'] }] },
        { trustTier: 'community_local' },
      )
    }, /invalid hostname/)
    assert.doesNotThrow(() => {
      validatePluginManifest(
        { ...baseManifest, id: 'anywhere.allowed', permissions: [{ kind: 'network:outbound', domains: ['*'] }] },
        { trustTier: 'official' },
      )
    })

    // 4. Malformed SemVer range & undefined id rejected (no RegExp.test('undefined') coercion)
    assert.throws(() => {
      validatePluginManifest({ ...baseManifest, engines: { anywhereai: 'not-a-semver' } }, { trustTier: 'community_local' })
    }, /SemVer/)
    assert.throws(() => {
      validatePluginManifest({ ...baseManifest, id: undefined as unknown as string }, { trustTier: 'community_local' })
    })

    // 5. Flagship community plugins in repo both target pluginApiVersion '1.0' and declare valid migration contracts
    const repoRoot = resolve(sdkRoot, '..', '..')
    for (const dir of ['community-git-worktree', 'community-literature']) {
      const m = JSON.parse(readFileSync(resolve(repoRoot, 'plugins', dir, 'manifest.json'), 'utf8'))
      assert.equal(m.pluginApiVersion, '1.0', `${dir} must target pluginApiVersion 1.0`)
      assert.ok(m.migration && typeof m.migration === 'object', `${dir} must declare symmetric migration contract`)
      validatePluginManifest(m, { trustTier: 'community_local' })
    }

    // 6. P1-3 parity: validates dependencies, presentation (accentColor/highlights/preview.lines), and ui.quickSettings
    assert.throws(() => {
      validatePluginManifest({ ...baseManifest, dependencies: { required: [baseManifest.id] } }, { trustTier: 'community_local' })
    }, /invalid dependency/)
    assert.throws(() => {
      validatePluginManifest({ ...baseManifest, dependencies: { required: ['anywhere.docs', 'anywhere.docs'] } }, { trustTier: 'community_local' })
    }, /duplicate dependency/)
    assert.throws(() => {
      validatePluginManifest({ ...baseManifest, presentation: { accentColor: 'red' } }, { trustTier: 'community_local' })
    }, /accentColor/)
    assert.throws(() => {
      validatePluginManifest(
        { ...baseManifest, presentation: { preview: { title: 'Demo', lines: 'not-an-array' as unknown as string[] } } },
        { trustTier: 'community_local' },
      )
    }, /preview/)
    assert.throws(() => {
      validatePluginManifest(
        { ...baseManifest, presentation: { highlights: 'bad' as unknown as [] } },
        { trustTier: 'community_local' },
      )
    }, /highlights/)
    assert.throws(() => {
      validatePluginManifest(
        {
          ...baseManifest,
          contributes: {
            ui: {
              quickSettings: [
                { id: 'qs1', title: 'Bad Toggle', icon: 'sparkles', kind: 'toggle', configToggleKey: '__proto__' },
              ],
            },
          },
        },
        { trustTier: 'community_local' },
      )
    }, /configToggleKey/)
    assert.doesNotThrow(() => {
      validatePluginManifest(
        {
          ...baseManifest,
          dependencies: { required: ['anywhere.docs'], recommended: ['anywhere.daily'] },
          presentation: {
            tagline: { zh: '简介', en: 'Tagline' },
            accentColor: '#2563eb',
            highlights: [{ title: { zh: '亮点', en: 'Highlight' }, description: { zh: '说明', en: 'Desc' } }],
            preview: { title: { zh: '预览', en: 'Preview' }, lines: [{ zh: '行 1', en: 'Line 1' }] },
          },
          contributes: {
            ui: {
              quickSettings: [
                { id: 'qs1', title: { zh: '开关', en: 'Toggle' }, icon: 'sparkles', kind: 'toggle', accentColor: '#2563eb', configToggleKey: 'enabled' },
              ],
            },
          },
        },
        { trustTier: 'community_local' },
      )
    })

    // 7. settingsWorkbench contract validation (official builtin-view gate, safe endpoints, prototype-key guard)
    assert.throws(() => {
      validatePluginManifest(
        {
          ...baseManifest,
          contributes: {
            ui: {
              settingsWorkbench: {
                pages: [
                  { id: 'hack', title: { zh: '非法', en: 'Bad' }, mode: 'builtin-view', builtinViewKey: 'sources-workbench' },
                ],
              },
            },
          },
        },
        { trustTier: 'community_local' },
      )
    }, /non-official.*builtin-view/i)

    assert.throws(() => {
      validatePluginManifest(
        {
          ...baseManifest,
          contributes: {
            ui: {
              settingsWorkbench: {
                pages: [
                  { id: 'bad-keys', title: { zh: '非法键', en: 'Bad Keys' }, mode: 'schema-subset', schemaKeys: ['__proto__'] },
                ],
              },
            },
          },
        },
        { trustTier: 'community_local' },
      )
    }, /schemaKey/)

    assert.throws(() => {
      validatePluginManifest(
        {
          ...baseManifest,
          contributes: {
            ui: {
              settingsWorkbench: {
                pages: [{ id: 'p1', title: { zh: '页', en: 'Page' }, mode: 'schema-subset', schemaKeys: ['k1'] }],
                dynamicLists: [
                  { id: 'dl1', sectionLabel: 'Channels', listEndpoint: '../escape', detailSduiEndpoint: 'items/:id' },
                ],
              },
            },
          },
        },
        { trustTier: 'community_local' },
      )
    }, /dynamicList/)

    assert.doesNotThrow(() => {
      validatePluginManifest(
        {
          ...baseManifest,
          contributes: {
            ui: {
              settingsWorkbench: {
                defaultPageId: 'reading',
                pages: [
                  { id: 'reading', title: { zh: '阅读', en: 'Reading' }, mode: 'schema-subset', schemaKeys: ['citationStyle'] },
                ],
                dynamicLists: [
                  {
                    id: 'feeds',
                    sectionLabel: { zh: '订阅源', en: 'Feeds' },
                    listEndpoint: 'feeds',
                    detailSduiEndpoint: 'feeds/:id',
                    createAction: { label: { zh: '新增', en: 'Add' }, sduiEndpoint: 'feeds/new' },
                  },
                ],
              },
            },
          },
        },
        { trustTier: 'community_local' },
      )
    })

    assert.doesNotThrow(() => {
      validatePluginManifest(
        {
          ...baseManifest,
          id: 'anywhere.sources',
          contributes: {
            ui: {
              settingsWorkbench: {
                defaultPageId: 'channels',
                pages: [
                  { id: 'channels', title: { zh: '信息源', en: 'Sources' }, mode: 'builtin-view', builtinViewKey: 'sources-workbench' },
                ],
              },
            },
          },
        },
        { trustTier: 'official' },
      )
    })

    // 8. Adversarial Review #1 regressions: reserved settingsWorkbench page IDs, strict isSafeSduiApiPath on dynamicLists, & navItems slug scoping
    for (const reservedId of ['manage', 'MANAGE', 'more-preferences', 'More-Preferences']) {
      assert.throws(() => {
        validatePluginManifest(
          {
            ...baseManifest,
            contributes: {
              ui: {
                settingsWorkbench: {
                  pages: [
                    { id: reservedId, title: { zh: '劫持', en: 'Hijack' }, mode: 'schema-subset', schemaKeys: ['k1'] },
                  ],
                },
              },
            },
          },
          { trustTier: 'community_local' },
        )
      }, /reserved/i, `Expected reserved page id "${reservedId}" to be rejected`)
    }
    for (const dynPrefixId of ['dyn:feeds', 'dyn-new:feeds']) {
      assert.throws(() => {
        validatePluginManifest(
          {
            ...baseManifest,
            contributes: {
              ui: {
                settingsWorkbench: {
                  pages: [
                    { id: dynPrefixId, title: { zh: '劫持', en: 'Hijack' }, mode: 'schema-subset', schemaKeys: ['k1'] },
                  ],
                },
              },
            },
          },
          { trustTier: 'community_local' },
        )
      }, /reserved|invalid settingsWorkbench page/i)
    }

    assert.throws(() => {
      validatePluginManifest(
        {
          ...baseManifest,
          contributes: {
            ui: {
              settingsWorkbench: {
                pages: [
                  { id: 'Reading', title: 'Reading 1', mode: 'schema-subset', schemaKeys: ['k1'] },
                  { id: 'reading', title: 'Reading 2', mode: 'schema-subset', schemaKeys: ['k2'] },
                ],
              },
            },
          },
        },
        { trustTier: 'community_local' },
      )
    }, /duplicate/i)

    for (const badEp of ['/api/v1/sessions', '%2e%2e/escape', 'foo\\bar', 'javascript:alert(1)', '//evil.example/x']) {
      assert.throws(() => {
        validatePluginManifest(
          {
            ...baseManifest,
            contributes: {
              ui: {
                settingsWorkbench: {
                  pages: [{ id: 'p1', title: 'Page', mode: 'schema-subset', schemaKeys: ['k1'] }],
                  dynamicLists: [
                    { id: 'dl1', sectionLabel: 'Feeds', listEndpoint: badEp, detailSduiEndpoint: 'items/:id' },
                  ],
                },
              },
            },
          },
          { trustTier: 'community_local' },
        )
      }, /dynamicList/i, `Expected unsafe dynamicList endpoint "${badEp}" to be rejected`)
    }

    // Third-party navItems must stay scoped under p/<slug>/ (matching Core validatePluginManifest)
    assert.throws(() => {
      validatePluginManifest(
        {
          ...baseManifest,
          slug: 'demo',
          contributes: {
            ui: {
              navItems: [
                {
                  id: 'hijack',
                  label: { zh: '越权', en: 'Hijack' },
                  icon: 'book-open',
                  route: 'p/other-plugin/home',
                  placement: 'secondary',
                  order: 10,
                  sdui: { schemaVersion: 'sdui/1', root: { type: 'Text', value: 'hijack' } },
                },
              ],
            },
          },
        },
        { trustTier: 'community_local' },
      )
    }, /p\/demo/i)

    assert.doesNotThrow(() => {
      validatePluginManifest(
        {
          ...baseManifest,
          slug: 'demo',
          contributes: {
            ui: {
              navItems: [
                {
                  id: 'home',
                  label: { zh: '主页', en: 'Home' },
                  icon: 'book-open',
                  route: 'p/demo/home',
                  placement: 'secondary',
                  order: 10,
                  sdui: { schemaVersion: 'sdui/1', root: { type: 'Text', value: 'ok' } },
                },
              ],
            },
          },
        },
        { trustTier: 'community_local' },
      )
    })
  })
})
