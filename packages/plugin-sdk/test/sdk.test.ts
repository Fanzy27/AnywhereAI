import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  defineBotTemplate,
  definePlugin,
  definePrompt,
  defineTool,
  sdui,
  SDUI_PRIMITIVES,
  validatePluginManifest,
  validateSduiViewSpec,
  validateToolWireName,
} from '../dist/index.js'

describe('@anywhereai/plugin-sdk', () => {
  it('defines a strongly typed plugin with all 16 SDUI primitives and valid JSON manifest', () => {
    assert.equal(SDUI_PRIMITIVES.length, 16)

    const view = sdui.view(
      sdui.stack('col', [
        sdui.splitPane(
          sdui.statMetric({ zh: '数量', en: 'Count' }, '$.count', { tone: 'ok' }),
          sdui.badge('$.status', 'info'),
          0.5,
        ),
        sdui.tabs([
          {
            id: 'list',
            label: { zh: '列表', en: 'List' },
            content: sdui.grid(2, [
              sdui.dataList(
                '$.items',
                sdui.stack('row', [
                  sdui.text('$.title', { variant: 'title', maxLines: 2 }),
                  sdui.image({ blobPath: '$.thumb', alt: 'Preview', maxHeightPx: 120 }),
                ], 'sm'),
                {
                  searchable: true,
                  itemAction: { kind: 'open_viewer', viewerId: 'reader', resourceId: '$.id' },
                },
              ),
              sdui.keyValueList([{ label: { zh: '分支', en: 'Branch' }, value: '$.branch', mono: true }]),
            ]),
          },
          {
            id: 'diff',
            label: { zh: '改动', en: 'Diff' },
            content: sdui.stack('col', [
              sdui.markdown('$.summary'),
              sdui.codeDiffBlock('$.diff', { language: 'ts', maxLines: 50 }),
              sdui.selectFilter('state', [{ value: 'open', label: { zh: '开启', en: 'Open' } }], 'open'),
              sdui.form(
                { note: { type: 'string', title: { zh: '备注', en: 'Note' } } },
                { zh: '提交', en: 'Submit' },
                { kind: 'api', method: 'POST', path: 'notes' },
              ),
              sdui.actionButton({ zh: '刷新', en: 'Refresh' }, { kind: 'api', method: 'POST', path: 'refresh' }, { variant: 'secondary' }),
              sdui.emptyState({ zh: '空', en: 'Empty' }),
            ], 'xs'),
          },
        ]),
      ], 'md'),
      { dataEndpoint: 'overview' },
    )

    assert.equal(validateSduiViewSpec(view).ok, true)

    const plugin = definePlugin({
      manifest: {
        id: 'community.sdk-demo',
        slug: 'sdkdemo',
        version: '0.2.0',
        pluginApiVersion: '0.2-beta',
        displayName: { zh: 'SDK 示例', en: 'SDK Demo' },
        description: { zh: '测试插件', en: 'Test plugin' },
        author: { name: 'Tester' },
        license: 'Apache-2.0',
        engines: { anywhereai: '>=0.2.0-0', protocolFeatures: ['plugins.v1'] },
        runtime: {
          core: { kind: 'out-of-proc-sidecar', stateScope: 'hub_singleton', transport: 'stdio' },
          web: { tier: 'sdui' },
        },
        permissions: ['storage:kv', 'ai:inject:bots'],
        contributes: {
          ui: {
            inspectorTabs: [
              { id: 'overview', title: { zh: '概览', en: 'Overview' }, icon: 'puzzle', order: 50, sdui: view },
            ],
          },
          tools: [
            defineTool({
              name: 'ping',
              description: 'Ping demo',
              inputSchema: { type: 'object', properties: { msg: { type: 'string' } }, required: ['msg'] },
              tier: 'read',
              recommendedTargets: { scopes: ['workspace_sessions'] },
            }),
          ],
          prompts: [
            definePrompt({
              id: 'hint',
              channel: 'static_system',
              priority: 50,
              tokenBudget: { maxTokens: 120, overflow: 'truncate' },
              recommendedTargets: { scopes: ['workspace_sessions'] },
              template: { zh: '调用 {{tool:ping}}', en: 'Use {{tool:ping}}' },
            }),
          ],
          botTemplates: [
            defineBotTemplate({
              key: 'helper',
              defaultName: { zh: '助手', en: 'Helper' },
              defaultRole: { zh: '测试助手', en: 'Test helper' },
              cardinality: 'singleton',
              nativeToolPolicy: 'readonly_sandbox',
              headless: true,
              executionStance: 'scoped_mcp_only',
              allowExternalMcpRelay: false,
              sessionMode: 'ephemeral_worker',
              baseSystemPrompt: { zh: '你是一个测试助手', en: 'You are a test helper' },
              defaultToolGrants: { pluginTools: ['ping'] },
            }),
          ],
        },
      },
      tools: {
        ping: (args) => ({ pong: args['msg'] }),
      },
    })

    const parsed = JSON.parse(plugin.toManifestJson())
    assert.equal(parsed.id, 'community.sdk-demo')
    assert.equal(validatePluginManifest(parsed).wireToolNames[0], 'mcp__aa__sdkdemo_ping')
  })

  it('rejects >64-char wire tool names, wildcard botTemplates, and unsafe SDUI primitives', () => {
    assert.throws(
      () => validateToolWireName('abcdefghijklmnop', 'a'.repeat(40)),
      /exceeds 64 chars/,
    )

    assert.throws(
      () => definePlugin({
        manifest: {
          id: 'community.bad-sdui',
          slug: 'badsdui',
          version: '0.1.0',
          pluginApiVersion: '0.2-beta',
          displayName: 'Bad',
          description: 'Bad',
          author: { name: 'Test' },
          license: 'MIT',
          runtime: { web: { tier: 'sdui' } },
          permissions: [],
          contributes: {
            ui: {
              inspectorTabs: [{
                id: 'x',
                title: 'X',
                icon: 'x',
                order: 1,
                sdui: {
                  schemaVersion: 'sdui/1',
                  root: { type: 'RawHtml', html: '<script>alert(1)</script>' } as never,
                },
              }],
            },
          },
        },
      }),
      /invalid sdui\/v1/,
    )

    assert.throws(
      () => definePlugin({
        manifest: {
          id: 'community.bad-wild',
          slug: 'badwild',
          version: '0.1.0',
          pluginApiVersion: '0.2-beta',
          displayName: 'Wild',
          description: 'Wild',
          author: { name: 'Test' },
          license: 'MIT',
          runtime: { core: { kind: 'none' } },
          permissions: [],
          contributes: {
            tools: [{
              name: 'ok',
              description: 'ok',
              inputSchema: { type: 'object' },
              tier: 'read',
              recommendedTargets: { scopes: ['plugin_bots'], botTemplates: ['*'] },
            }],
          },
        },
      }),
      /wildcard/,
    )

    assert.throws(
      () => definePlugin({
        manifest: {
          id: 'community.bad-draft',
          slug: 'baddraft',
          version: '0.1.0',
          pluginApiVersion: '0.2-beta',
          displayName: 'Bad Draft',
          description: 'Bad Draft',
          author: { name: 'Test' },
          license: 'MIT',
          runtime: { web: { tier: 'sdui' } },
          permissions: [],
          contributes: {
            ui: {
              draftSessionOptions: [{
                id: 'bad',
                label: '<script>alert(1)</script>',
                fields: { a: { type: 'boolean', title: 'A' } },
              }],
            },
          },
        },
      }),
      /invalid draftSessionOptions/,
    )

    // `requiresHumanApproval: true` is valid on `strict_confirm` `act` tools and forbidden on `safe_scoped_sink`
    const okConfirm = definePlugin({
      manifest: {
        id: 'community.strict-push',
        slug: 'strictpush',
        version: '0.1.0',
        pluginApiVersion: '0.2-beta',
        displayName: 'Strict Push',
        description: 'Strict confirm test',
        author: { name: 'Test' },
        license: 'MIT',
        runtime: { core: { kind: 'none' } },
        permissions: [{ kind: 'device:verbs', verbs: ['git.push'] }],
        contributes: {
          tools: [
            defineTool({
              name: 'push_branch',
              description: 'Push branch with human confirmation',
              inputSchema: { type: 'object' },
              tier: 'act',
              taintPolicy: 'strict_confirm',
              requiresHumanApproval: true,
              recommendedTargets: { scopes: ['workspace_sessions'] },
            }),
          ],
        },
      },
    })
    assert.equal(okConfirm.manifest.contributes?.tools?.[0]?.requiresHumanApproval, true)

    assert.throws(
      () => definePlugin({
        manifest: {
          id: 'community.bad-confirm',
          slug: 'badconfirm',
          version: '0.1.0',
          pluginApiVersion: '0.2-beta',
          displayName: 'Bad Confirm',
          description: 'Conflicting taintPolicy and requiresHumanApproval',
          author: { name: 'Test' },
          license: 'MIT',
          runtime: { core: { kind: 'none' } },
          permissions: [],
          contributes: {
            tools: [{
              name: 'bad_sink',
              description: 'bad',
              inputSchema: { type: 'object' },
              tier: 'act',
              taintPolicy: 'safe_scoped_sink',
              taintScope: { boundary: 'bound_worktree' },
              requiresHumanApproval: true,
              recommendedTargets: { scopes: ['workspace_sessions'] },
            }],
          },
        },
      }),
      /requiresHumanApproval=true must use taintPolicy="strict_confirm"/,
    )
  })
})
