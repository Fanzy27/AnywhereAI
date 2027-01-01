import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createMockPluginHost } from '@anywhereai/plugin-test-kit'
import { starterBookmarksPlugin } from '../src/index.ts'

const PKG_ROOT = fileURLToPath(new URL('../', import.meta.url))

test('plugin-template manifest.json matches definePlugin().toManifestJson() and targets frozen SDK 1.0', () => {
  const onDisk = JSON.parse(readFileSync(join(PKG_ROOT, 'manifest.json'), 'utf8'))
  assert.deepEqual(onDisk, starterBookmarksPlugin.manifest)
  assert.equal(starterBookmarksPlugin.manifest.pluginApiVersion, '1.0')
  assert.equal(starterBookmarksPlugin.manifest.engines?.anywhereai, '>=0.2.0-0')
  assert.equal(starterBookmarksPlugin.manifest.distribution?.builtin, false)
})

test('plugin-template end-to-end tools, SDUI routes, privacy gate, migration & purge', async () => {
  const host = createMockPluginHost()
  await host.register(starterBookmarksPlugin)

  const added = await host.callTool(starterBookmarksPlugin.manifest.id, 'add_bookmark', {
    title: 'AnywhereAI Plugin Docs',
    note: 'Frozen SDK v1.0.0 reference',
    tag: 'docs',
  })
  assert.equal(added['ok'], true)
  assert.equal(added['count'], 1)

  const listed = await host.callTool(starterBookmarksPlugin.manifest.id, 'list_bookmarks', { tag: 'docs' })
  assert.equal(listed['count'], 1)

  const routeRes = (await host.callRoute(starterBookmarksPlugin.manifest.id, 'GET', 'bookmarks')) as {
    count: number
    tagCount: number
  }
  assert.equal(routeRes.count, 1)
  assert.equal(routeRes.tagCount, 1)

  // Non-official plugin blocked in sensitive sessions
  await assert.rejects(
    () => host.callTool(starterBookmarksPlugin.manifest.id, 'list_bookmarks', {}, { sessionPrivacy: 'sensitive' }),
    /sensitive/i,
  )

  // Symmetric migration export -> purge -> reinstall -> import
  const bundle = await host.exportMigration(starterBookmarksPlugin.manifest.id)
  assert.equal(bundle.pluginId, starterBookmarksPlugin.manifest.id)
  await host.uninstall(starterBookmarksPlugin.manifest.id, { mode: 'purge' })
  await host.register(starterBookmarksPlugin)
  const imported = await host.importMigration(starterBookmarksPlugin.manifest.id, bundle, { mode: 'replace' })
  assert.equal(imported.ok, true)
  assert.equal(imported.imported['bookmarks'], 1)

  const afterImport = await host.callTool(starterBookmarksPlugin.manifest.id, 'list_bookmarks', {})
  assert.equal(afterImport['count'], 1)
})
