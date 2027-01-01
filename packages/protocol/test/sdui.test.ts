import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_SDUI_DEPTH,
  MAX_SDUI_NODES,
  SDUI_PRIMITIVES,
  SDUI_SCHEMA_VERSION,
  validateSduiViewSpec,
  validateSduiNode,
} from '../src/index.ts'

describe('sdui/v1 closed 16-primitive schema & safety validator', () => {
  test('exposes exactly the 16 closed primitives', () => {
    assert.equal(SDUI_SCHEMA_VERSION, 'sdui/1')
    assert.equal(SDUI_PRIMITIVES.length, 16)
    assert.deepEqual([...SDUI_PRIMITIVES], [
      'Stack',
      'SplitPane',
      'Tabs',
      'Grid',
      'Text',
      'Markdown',
      'Badge',
      'KeyValueList',
      'DataList',
      'CodeDiffBlock',
      'StatMetric',
      'Image',
      'Form',
      'ActionButton',
      'SelectFilter',
      'EmptyState',
    ])
  })

  test('validates a full tree using all 16 primitives and all 5 action kinds', () => {
    const spec = {
      schemaVersion: 'sdui/1',
      dataEndpoint: 'overview',
      root: {
        type: 'Stack',
        direction: 'col',
        gap: 'md',
        children: [
          {
            type: 'Grid',
            cols: 2,
            children: [
              { type: 'StatMetric', label: { zh: '事件', en: 'Events' }, value: '{{metrics.total}}', delta: '+4', tone: 'ok' },
              { type: 'Badge', label: 'Active', tone: 'info' },
            ],
          },
          {
            type: 'SplitPane',
            ratio: 0.4,
            left: {
              type: 'Stack',
              direction: 'col',
              children: [
                {
                  type: 'SelectFilter',
                  paramKey: 'state',
                  options: [{ value: 'all', label: { zh: '全部', en: 'All' } }],
                },
                {
                  type: 'DataList',
                  itemsPath: '$.items',
                  itemAction: { kind: 'navigate', route: '#/docs/overview' },
                  itemTemplate: { type: 'Text', value: '{{title}}', variant: 'body' },
                },
              ],
            },
            right: {
              type: 'Tabs',
              tabs: [
                {
                  id: 'detail',
                  label: { zh: '详情', en: 'Detail' },
                  content: {
                    type: 'Stack',
                    direction: 'col',
                    children: [
                      { type: 'Text', value: 'Summary text', variant: 'title' },
                      { type: 'Markdown', value: '**Bold** markdown' },
                      { type: 'KeyValueList', items: [{ label: { zh: '作者', en: 'Author' }, value: '{{author}}' }] },
                      { type: 'CodeDiffBlock', diffPath: '$.diff', language: 'diff' },
                      { type: 'Image', blobPath: 'blobs/preview.png', alt: 'Preview', maxHeightPx: 200 },
                    ],
                  },
                },
                {
                  id: 'actions',
                  label: { zh: '操作', en: 'Actions' },
                  content: {
                    type: 'Stack',
                    direction: 'col',
                    children: [
                      {
                        type: 'Form',
                        submitLabel: { zh: '保存', en: 'Save' },
                        fields: {
                          name: { type: 'string', title: { zh: '名称', en: 'Name' }, uiWidget: 'text' },
                          enabled: { type: 'boolean', title: { zh: '启用', en: 'Enabled' }, uiWidget: 'toggle' },
                        },
                        submitAction: { kind: 'api', method: 'POST', path: 'save', bodyTemplate: { name: '{{form.name}}' } },
                      },
                      {
                        type: 'ActionButton',
                        label: { zh: '打开查看器', en: 'Open viewer' },
                        action: { kind: 'open_viewer', viewerId: 'demo.viewer', resourceId: '{{id}}' },
                      },
                      {
                        type: 'ActionButton',
                        label: { zh: '插入引用', en: 'Insert ref' },
                        action: { kind: 'chat_insert_ref', ref: { kind: 'item', id: '{{id}}', label: '{{title}}' } },
                      },
                      {
                        type: 'ActionButton',
                        label: { zh: '发给对话', en: 'Send prompt' },
                        action: { kind: 'chat_send_prompt', textTemplate: 'Summarize {{title}}' },
                      },
                      { type: 'EmptyState', title: { zh: '暂无', en: 'Empty' }, description: { zh: '无内容', en: 'Nothing here' } },
                    ],
                  },
                },
              ],
            },
          },
        ],
      },
    }
    const res = validateSduiViewSpec(spec)
    assert.equal(res.ok, true, res.ok ? '' : res.issues.join('; '))
  })

  test('rejects unknown primitives, raw HTML/script payloads, unsafe URL schemes, depth > 12, and nodes > 250', () => {
    const unknown = validateSduiNode({ type: 'Script', code: 'alert(1)' })
    assert.equal(unknown.ok, false)

    const htmlInMarkdown = validateSduiViewSpec({
      schemaVersion: 'sdui/1',
      root: { type: 'Markdown', value: 'Hello <script>alert(1)</script>' },
    })
    assert.equal(htmlInMarkdown.ok, false)

    const iframeInText = validateSduiViewSpec({
      schemaVersion: 'sdui/1',
      root: { type: 'Text', value: '<iframe src="https://evil.test"></iframe>' },
    })
    assert.equal(iframeInText.ok, false)

    const externalImage = validateSduiViewSpec({
      schemaVersion: 'sdui/1',
      root: { type: 'Image', blobPath: 'https://evil.test/pixel.png' },
    })
    assert.equal(externalImage.ok, false)

    const jsRoute = validateSduiViewSpec({
      schemaVersion: 'sdui/1',
      root: {
        type: 'ActionButton',
        label: 'Run',
        action: { kind: 'navigate', route: 'javascript:alert(1)' },
      },
    })
    assert.equal(jsRoute.ok, false)

    const externalApi = validateSduiViewSpec({
      schemaVersion: 'sdui/1',
      root: {
        type: 'ActionButton',
        label: 'Call',
        action: { kind: 'api', method: 'POST', path: 'https://evil.test/exfil' },
      },
    })
    assert.equal(externalApi.ok, false)

    // Depth overflow (> MAX_SDUI_DEPTH)
    let deep: Record<string, unknown> = { type: 'Text', value: 'leaf' }
    for (let i = 0; i < MAX_SDUI_DEPTH + 1; i++) {
      deep = { type: 'Stack', direction: 'col', children: [deep] }
    }
    const deepRes = validateSduiViewSpec({ schemaVersion: 'sdui/1', root: deep })
    assert.equal(deepRes.ok, false)

    // Node count overflow (> MAX_SDUI_NODES)
    const groups = Array.from({ length: 6 }, (_, g) => ({
      type: 'Stack',
      direction: 'col',
      children: Array.from({ length: 50 }, (_, i) => ({ type: 'Text', value: `item ${g}-${i}` })),
    }))
    const many = { type: 'Stack', direction: 'col', children: groups }
    assert.ok(6 * 50 > MAX_SDUI_NODES)
    const manyRes = validateSduiViewSpec({ schemaVersion: 'sdui/1', root: many })
    assert.equal(manyRes.ok, false)

    // Adversarial scheme bypasses: data:image/svg+xml, vbscript:, control-char obfuscated javascript:, protocol-relative //, URL-encoded traversal
    assert.equal(
      validateSduiViewSpec({
        schemaVersion: 'sdui/1',
        root: { type: 'Markdown', value: '[click](data:image/svg+xml;base64,PHN2Zz4=)' },
      }).ok,
      false,
    )
    assert.equal(
      validateSduiViewSpec({
        schemaVersion: 'sdui/1',
        root: { type: 'Text', value: 'java\tscript:alert(1)' },
      }).ok,
      false,
    )
    assert.equal(
      validateSduiViewSpec({
        schemaVersion: 'sdui/1',
        root: { type: 'Image', blobPath: '//evil.test/track.png' },
      }).ok,
      false,
    )
    assert.equal(
      validateSduiViewSpec({
        schemaVersion: 'sdui/1',
        root: {
          type: 'ActionButton',
          label: 'Jump',
          action: { kind: 'navigate', route: '#//evil.test/phish' },
        },
      }).ok,
      false,
    )
    assert.equal(
      validateSduiViewSpec({
        schemaVersion: 'sdui/1',
        root: {
          type: 'ActionButton',
          label: 'Traverse',
          action: { kind: 'api', method: 'POST', path: 'items/%2e%2e/admin' },
        },
      }).ok,
      false,
    )

    // Prototype pollution defense in JSONPath, DataList.groupBy, SelectFilter.paramKey, Form.fields, bodyTemplate
    assert.equal(
      validateSduiViewSpec({
        schemaVersion: 'sdui/1',
        root: {
          type: 'DataList',
          itemsPath: '$.__proto__.items',
          itemTemplate: { type: 'Text', value: 'x' },
        },
      }).ok,
      false,
    )
    assert.equal(
      validateSduiViewSpec({
        schemaVersion: 'sdui/1',
        root: {
          type: 'DataList',
          itemsPath: '$.items',
          groupBy: 'constructor',
          itemTemplate: { type: 'Text', value: 'x' },
        },
      }).ok,
      false,
    )
    assert.equal(
      validateSduiViewSpec({
        schemaVersion: 'sdui/1',
        root: {
          type: 'SelectFilter',
          paramKey: 'prototype',
          options: [{ value: 'a', label: 'A' }],
        },
      }).ok,
      false,
    )
    const pollutedBody = JSON.parse('{"constructor":{"polluted":true}}')
    assert.equal(
      validateSduiViewSpec({
        schemaVersion: 'sdui/1',
        root: {
          type: 'ActionButton',
          label: 'Pollute',
          action: { kind: 'api', method: 'POST', path: 'run', bodyTemplate: pollutedBody },
        },
      }).ok,
      false,
    )
  })
})
