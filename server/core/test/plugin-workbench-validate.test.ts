import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { validatePluginManifest, type PluginManifest } from '../src/kernel/plugins/types.ts'

const baseManifest: PluginManifest = {
  id: 'community.demo-workbench',
  slug: 'demowb',
  version: '1.0.0',
  pluginApiVersion: '1.0',
  displayName: { zh: '演示工作台', en: 'Demo Workbench' },
  description: { zh: '用于校验 settingsWorkbench 契约', en: 'Validates settingsWorkbench contract' },
  author: { name: 'Tester' },
  license: 'Apache-2.0',
  runtime: {
    core: { kind: 'out-of-proc-sidecar', stateScope: 'hub_singleton', transport: 'stdio' },
    web: { tier: 'sdui' },
  },
  permissions: ['storage:kv'],
  contributes: {},
}

describe('Core validatePluginManifest settingsWorkbench security guards (Review #1 P1-1 & P1-2)', () => {
  test('rejects reserved kernel page IDs (manage, more-preferences, dyn:*, dyn-new:*) and case-insensitive duplicates', () => {
    for (const reservedId of ['manage', 'MANAGE', 'more-preferences', 'More-Preferences']) {
      assert.throws(
        () =>
          validatePluginManifest(
            {
              ...baseManifest,
              contributes: {
                ui: {
                  settingsWorkbench: {
                    pages: [
                      {
                        id: reservedId,
                        title: { zh: '覆盖卸载页', en: 'Shadow Manage' },
                        mode: 'schema-subset',
                        schemaKeys: ['apiKey'],
                      },
                    ],
                  },
                },
              },
            },
            'community_local',
          ),
        /reserved/i,
        `Core validatePluginManifest must reject reserved page id "${reservedId}"`,
      )
    }
    for (const dynPrefixId of ['dyn:feeds', 'dyn-new:feeds']) {
      assert.throws(
        () =>
          validatePluginManifest(
            {
              ...baseManifest,
              contributes: {
                ui: {
                  settingsWorkbench: {
                    pages: [
                      {
                        id: dynPrefixId,
                        title: { zh: '覆盖动态路由', en: 'Shadow Dyn' },
                        mode: 'schema-subset',
                        schemaKeys: ['apiKey'],
                      },
                    ],
                  },
                },
              },
            },
            'community_local',
          ),
        /reserved|invalid settingsWorkbench page/i,
      )
    }

    assert.throws(
      () =>
        validatePluginManifest(
          {
            ...baseManifest,
            contributes: {
              ui: {
                settingsWorkbench: {
                  pages: [
                    { id: 'General', title: 'General 1', mode: 'schema-subset', schemaKeys: ['a'] },
                    { id: 'general', title: 'General 2', mode: 'schema-subset', schemaKeys: ['b'] },
                  ],
                },
              },
            },
          },
          'community_local',
        ),
      /duplicate/i,
    )
  })

  test('enforces isSafeSduiApiPath on dynamicLists endpoints (blocks leading slash, encoded traversal, backslashes, schemes)', () => {
    for (const badEp of ['/api/v1/sessions', '../escape', '%2e%2e/escape', 'sub/%2f..', 'foo\\bar', 'javascript:alert(1)', 'https://evil.example/a']) {
      assert.throws(
        () =>
          validatePluginManifest(
            {
              ...baseManifest,
              contributes: {
                ui: {
                  settingsWorkbench: {
                    pages: [{ id: 'p1', title: 'Page', mode: 'schema-subset', schemaKeys: ['a'] }],
                    dynamicLists: [
                      { id: 'feeds', sectionLabel: 'Feeds', listEndpoint: badEp, detailSduiEndpoint: 'feeds/:id' },
                    ],
                  },
                },
              },
            },
            'community_local',
          ),
        /dynamicList/i,
        `Core validatePluginManifest must reject unsafe listEndpoint "${badEp}"`,
      )

      assert.throws(
        () =>
          validatePluginManifest(
            {
              ...baseManifest,
              contributes: {
                ui: {
                  settingsWorkbench: {
                    pages: [{ id: 'p1', title: 'Page', mode: 'schema-subset', schemaKeys: ['a'] }],
                    dynamicLists: [
                      {
                        id: 'feeds',
                        sectionLabel: 'Feeds',
                        listEndpoint: 'feeds',
                        detailSduiEndpoint: 'feeds/:id',
                        createAction: { label: 'Add', sduiEndpoint: badEp },
                      },
                    ],
                  },
                },
              },
            },
            'community_local',
          ),
        /invalid createAction on dynamicList/i,
        `Core validatePluginManifest must reject unsafe createAction.sduiEndpoint "${badEp}"`,
      )
    }

    assert.doesNotThrow(() =>
      validatePluginManifest(
        {
          ...baseManifest,
          contributes: {
            ui: {
              settingsWorkbench: {
                defaultPageId: 'reading',
                pages: [
                  {
                    id: 'reading',
                    group: 'prefs',
                    groupLabel: { zh: '阅读偏好', en: 'Reading Preferences' },
                    title: { zh: '阅读器', en: 'Reader' },
                    mode: 'schema-subset',
                    schemaKeys: ['fontSize'],
                  },
                ],
                dynamicLists: [
                  {
                    id: 'feeds',
                    sectionLabel: { zh: '订阅通道', en: 'Feed Channels' },
                    listEndpoint: 'feeds',
                    detailSduiEndpoint: 'feeds/:id',
                    createAction: { label: { zh: '添加', en: 'Add' }, sduiEndpoint: 'feeds/new' },
                  },
                ],
              },
            },
          },
        },
        'community_local',
      ),
    )
  })
})
