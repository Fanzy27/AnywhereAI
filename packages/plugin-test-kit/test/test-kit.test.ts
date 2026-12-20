import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { definePlugin, defineTool } from '@anywhereai/plugin-sdk'
import { createMockPluginHost } from '../dist/index.js'

describe('@anywhereai/plugin-test-kit', () => {
  it('runs a definePlugin() plugin end-to-end inside createMockPluginHost with isolated storage, privacy, capabilities & lifecycle', async () => {
    const host = createMockPluginHost()
    let enableCount = 0
    let disableCount = 0

    const notesPlugin = definePlugin({
      manifest: {
        id: 'community.notes-test',
        slug: 'notest',
        version: '0.1.0',
        pluginApiVersion: '0.2-beta',
        displayName: 'Notes Test',
        description: 'In-memory mock host test plugin',
        author: { name: 'Tester' },
        license: 'Apache-2.0',
        runtime: { core: { kind: 'out-of-proc-sidecar', stateScope: 'hub_singleton', transport: 'stdio' } },
        permissions: ['storage:kv', 'storage:blobs', 'ai:inject:bots'],
        capabilities: {
          provides: [{ id: 'notes.store', version: '1.0.0', methods: ['count'] }],
        },
        contributes: {
          tools: [
            defineTool({
              name: 'save_note',
              description: 'Save a note',
              inputSchema: { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string' } }, required: ['id', 'text'] },
              tier: 'act',
              recommendedTargets: { scopes: ['workspace_sessions'] },
            }),
            defineTool({
              name: 'get_note',
              description: 'Get a note',
              inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
              tier: 'read',
              recommendedTargets: { scopes: ['workspace_sessions'] },
            }),
          ],
        },
      },
      tools: {
        async save_note(args, ctx) {
          await ctx.storage.collections.put('notes', String(args['id']), { text: String(args['text']) })
          await ctx.storage.kv.set('last_id', String(args['id']))
          await ctx.snapshots.push('latest-note', 'session:s1', `Note: ${String(args['text'])}`)
          return { saved: true, id: args['id'] }
        },
        async get_note(args, ctx) {
          const doc = await ctx.storage.collections.get('notes', String(args['id']))
          return { found: Boolean(doc), doc }
        },
      },
      capabilities: {
        'notes.store': {
          async count(_payload, ctx) {
            const all = await ctx.storage.collections.query('notes')
            return { count: all.length }
          },
        },
      },
      routes: {
        'GET:summary': async (_req, ctx) => ({
          lastId: await ctx.storage.kv.get('last_id'),
        }),
      },
      onEnable: () => { enableCount++ },
      onDisable: () => { disableCount++ },
    })

    await host.register(notesPlugin)
    assert.equal(enableCount, 1)

    // Tool execution + storage + snapshots + capabilities + routes
    const saved = await host.callTool('community.notes-test', 'save_note', { id: 'n1', text: 'hello' })
    assert.equal(saved['saved'], true)

    const loaded = await host.callTool('community.notes-test', 'get_note', { id: 'n1' })
    assert.deepEqual(loaded['doc'], { text: 'hello' })

    const capRes = await host.invokeCapability<unknown, { count: number }>('notes.store', 'count', {})
    assert.equal(capRes.count, 1)

    const routeRes = await host.callRoute('community.notes-test', 'GET', 'summary') as { lastId: string }
    assert.equal(routeRes.lastId, 'n1')

    assert.equal(host.getSnapshots('session:s1').length, 1)

    // Sensitive session blocks non-official plugin tools
    await assert.rejects(
      () => host.callTool('community.notes-test', 'get_note', { id: 'n1' }, { sessionPrivacy: 'sensitive' }),
      /sensitive sessions/,
    )

    // Missing required schema field fails with E_VALIDATION
    await assert.rejects(
      () => host.callTool('community.notes-test', 'get_note', {}),
      /missing required argument/,
    )

    // Disable -> E_PLUGIN_DISABLED; Uninstall keep_data retains storage; purge clears storage
    await host.disable('community.notes-test')
    assert.equal(disableCount, 1)
    await assert.rejects(
      () => host.callTool('community.notes-test', 'get_note', { id: 'n1' }),
      /disabled/,
    )

    await host.uninstall('community.notes-test', { mode: 'keep_data' })
    assert.equal(await host.getStorage('community.notes-test').kv.get('last_id'), 'n1')

    await host.uninstall('community.notes-test', { mode: 'purge' })
    assert.equal(await host.getStorage('community.notes-test').kv.get('last_id'), null)
    assert.equal(host.getSnapshots('session:s1').length, 0)
    assert.ok(host.getAudits().length >= 4)
  })
})
