import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { defineMigration, definePlugin } from '@anywhereai/plugin-sdk'
import { createMockPluginHost } from '../dist/index.js'

describe('@anywhereai/plugin-test-kit Phase 4 symmetric migration harness', () => {
  it('supports export -> reset -> import -> fullResync round-trip on MockPluginHost', async () => {
    const host = createMockPluginHost()
    let rows: Array<{ id: string; text: string; sensitive?: boolean }> = [
      { id: 'n1', text: 'public note' },
      { id: 'n2', text: 'sealed note', sensitive: true },
    ]

    const plugin = definePlugin({
      manifest: {
        id: 'community.mig-demo',
        slug: 'migdm',
        version: '1.0.0',
        pluginApiVersion: '1.0',
        displayName: 'Migration Demo',
        description: 'Tests symmetric migration in MockPluginHost',
        author: { name: 'Tester' },
        license: 'Apache-2.0',
        engines: { anywhereai: '>=0.2.0-0' },
        runtime: { core: { kind: 'out-of-proc-sidecar', stateScope: 'hub_singleton', transport: 'stdio' } },
        permissions: ['storage:kv'],
        contributes: {},
        migration: defineMigration({
          schemaVersion: 1,
          export: 'demo.export',
          import: 'demo.import',
          fullResyncMethod: 'demo.fullResync',
        }),
      },
      migration: {
        async export({ includeSensitive }) {
          const items = includeSensitive ? rows : rows.filter((r) => !r.sensitive)
          return { payload: { items }, counts: { items: items.length } }
        },
        async import({ mode, allowSensitive, dryRun, payload }) {
          const incoming = Array.isArray(payload['items'])
            ? (payload['items'] as Array<{ id: string; text: string; sensitive?: boolean }>)
            : []
          const allowed = incoming.filter((r) => !r.sensitive || allowSensitive)
          const skippedCount = incoming.length - allowed.length
          if (!dryRun) {
            if (mode === 'replace') rows = [...allowed]
            else {
              const map = new Map(rows.map((r) => [r.id, r]))
              for (const item of allowed) map.set(item.id, item)
              rows = [...map.values()]
            }
          }
          return { imported: { items: allowed.length }, skipped: { items: skippedCount } }
        },
        async fullResync() {
          return { ok: true, resynced: { items: rows.length } }
        },
      },
    })

    await host.register(plugin)

    // 1. Default export excludes sensitive rows
    const pubBundle = await host.exportMigration('community.mig-demo')
    assert.equal(pubBundle.counts?.['items'], 1)
    assert.equal((pubBundle.payload['items'] as unknown[]).length, 1)

    // 2. Full export includes sensitive rows
    const fullBundle = await host.exportMigration('community.mig-demo', { includeSensitive: true })
    assert.equal(fullBundle.counts?.['items'], 2)
    assert.equal(fullBundle.includeSensitive, true)

    // 3. Importing sensitive bundle without allowSensitive is rejected (E_FORBIDDEN)
    await assert.rejects(
      () => host.importMigration('community.mig-demo', fullBundle, { mode: 'replace', allowSensitive: false }),
      /allowSensitive/,
    )

    // 4. Wipe state and dry-run import with allowSensitive makes zero mutations
    rows = []
    const dryRes = await host.importMigration('community.mig-demo', fullBundle, {
      mode: 'replace',
      allowSensitive: true,
      dryRun: true,
    })
    assert.equal(dryRes.imported['items'], 2)
    assert.equal(rows.length, 0, 'dryRun must not mutate state')

    // 5. Real replace import with allowSensitive restores all rows
    const realRes = await host.importMigration('community.mig-demo', fullBundle, {
      mode: 'replace',
      allowSensitive: true,
      dryRun: false,
    })
    assert.equal(realRes.imported['items'], 2)
    assert.equal(rows.length, 2)

    // 6. fullResync reports restored count
    const resync = await host.fullResyncMigration('community.mig-demo', { reason: 'verify' })
    assert.equal(resync.ok, true)
    assert.equal(resync.resynced?.['items'], 2)

    // 7. Envelope checksum binds includeSensitive & pluginId (tampering rejected)
    await assert.rejects(
      () => host.importMigration('community.mig-demo', { ...fullBundle, includeSensitive: false }, { mode: 'merge', allowSensitive: false }),
      /checksum/i,
    )
    await assert.rejects(
      () => host.importMigration('community.mig-demo', { ...fullBundle, pluginId: 'community.other' }, { mode: 'merge', allowSensitive: true }),
      /pluginId|checksum/i,
    )

    // 8. Prototype pollution and deep nesting (>24) fail closed
    const polluted = JSON.parse(JSON.stringify(fullBundle))
    Object.defineProperty(polluted.payload, '__proto__', { value: { pwn: true }, enumerable: true })
    await assert.rejects(
      () => host.importMigration('community.mig-demo', polluted, { mode: 'merge', allowSensitive: true }),
      /forbidden|prototype|checksum/i,
    )

    let deep: Record<string, unknown> = { leaf: 1 }
    for (let i = 0; i < 30; i++) deep = { nested: deep }
    await assert.rejects(
      () => host.importMigration('community.mig-demo', { ...fullBundle, payload: deep }, { mode: 'merge', allowSensitive: true }),
      /depth|checksum/i,
    )
  })
})
