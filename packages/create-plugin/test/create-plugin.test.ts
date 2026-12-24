import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { validatePluginManifest, type PluginManifest } from '@anywhereai/plugin-sdk'
import { PLUGIN_TEMPLATE_KINDS, scaffoldPlugin } from '../src/index.ts'

test('scaffoldPlugin generates valid v1.0 plugins for all 4 template kinds', () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-create-plugin-test-'))
  try {
    for (const template of PLUGIN_TEMPLATE_KINDS) {
      const slug = template.replace(/[^a-z0-9]/g, '').slice(0, 12)
      const dir = join(root, template)
      const res = scaffoldPlugin({
        targetDir: dir,
        id: `community.test-${slug}`,
        slug,
        template,
        displayName: `Test ${template}`,
        author: 'Test Author',
      })
      assert.equal(res.template, template)
      assert.ok(existsSync(join(dir, 'manifest.json')))
      assert.ok(existsSync(join(dir, 'src/index.ts')))
      assert.ok(existsSync(join(dir, 'test/plugin.test.ts')))
      assert.ok(existsSync(join(dir, '.github/workflows/release-plugin.yml')))
      if (template === 'webview-companion') {
        assert.ok(existsSync(join(dir, 'web-dist/companion.html')))
      }
      const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as PluginManifest
      assert.equal(manifest.pluginApiVersion, '1.0')
      assert.equal(manifest.engines?.anywhereai, '>=0.2.0-0')
      assert.equal(manifest.distribution?.builtin, false)
      const val = validatePluginManifest(manifest, { trustTier: 'community_local' })
      assert.equal(val.ok, true)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('scaffoldPlugin rejects reserved anywhere.* namespace and non-empty directory without --force', () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-create-plugin-neg-'))
  try {
    assert.throws(
      () => scaffoldPlugin({ targetDir: join(root, 'bad'), id: 'anywhere.spoof', slug: 'spoof' }),
      /reserved "anywhere\.\*"/i,
    )
    const dir = join(root, 'existing')
    scaffoldPlugin({ targetDir: dir, id: 'community.first', slug: 'first' })
    assert.throws(
      () => scaffoldPlugin({ targetDir: dir, id: 'community.first', slug: 'first' }),
      /not empty/i,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('red-team hardening: HTML-escapes webview displayName, safe link schemes, symlink protection & release workflow', () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-create-plugin-rt-'))
  try {
    // 1. HTML tag injection in displayName is blocked fail-closed by manifest validation,
    //    while special HTML entities (&, ", ') are strictly HTML-escaped in companion.html
    assert.throws(
      () =>
        scaffoldPlugin({
          targetDir: join(root, 'raw-tag-blocked'),
          id: 'community.tag-xss',
          slug: 'tagxss',
          template: 'webview-companion',
          displayName: 'Notes</title><img src=x onerror=alert(1)>',
        }),
      /script\/HTML tags/i,
    )
    const xssDir = join(root, 'xss-companion')
    scaffoldPlugin({
      targetDir: xssDir,
      id: 'community.2d-pdf',
      slug: '2dpdf',
      template: 'webview-companion',
      displayName: `Notes & "Friends" '26`,
    })
    const html = readFileSync(join(xssDir, 'web-dist/companion.html'), 'utf8')
    assert.ok(html.includes('Notes &amp; &quot;Friends&quot; &#39;26'), 'companion.html MUST HTML-escape special chars in displayName')

    const manifest = JSON.parse(readFileSync(join(xssDir, 'manifest.json'), 'utf8')) as PluginManifest
    assert.equal(manifest.contributes?.ui?.linkSchemes?.[0]?.scheme, 'x2dpdf')
    assert.equal(validatePluginManifest(manifest, { trustTier: 'community_local' }).ok, true)

    // 2. Blocked link scheme (`doc`) is prefixed safely (`xdoc`)
    const docSlugDir = join(root, 'doc-companion')
    scaffoldPlugin({
      targetDir: docSlugDir,
      id: 'community.doc-reader',
      slug: 'doc',
      template: 'webview-companion',
    })
    const docManifest = JSON.parse(readFileSync(join(docSlugDir, 'manifest.json'), 'utf8')) as PluginManifest
    assert.equal(docManifest.contributes?.ui?.linkSchemes?.[0]?.scheme, 'xdoc')

    // 3. Refuses symlink targetDir even with force: true
    const realTarget = mkdtempSync(join(tmpdir(), 'aa-create-plugin-symtarget-'))
    try {
      const symTarget = join(root, 'symlink-dir')
      symlinkSync(realTarget, symTarget)
      assert.throws(
        () => scaffoldPlugin({ targetDir: symTarget, id: 'community.sym-test', slug: 'symtest', force: true }),
        /symlink/i,
      )
    } finally {
      rmSync(realTarget, { recursive: true, force: true })
    }

    // 4. Scaffolded package.json includes @anywhereai/plugin-cli & release-plugin.yml builds, publishes & uses valid pinned SHAs
    const pkgJson = JSON.parse(readFileSync(join(xssDir, 'package.json'), 'utf8')) as { devDependencies: Record<string, string> }
    assert.ok(pkgJson.devDependencies['@anywhereai/plugin-cli'], 'Scaffolded package.json must declare @anywhereai/plugin-cli')
    const relYml = readFileSync(join(xssDir, '.github/workflows/release-plugin.yml'), 'utf8')
    assert.ok(relYml.includes('npm run build'))
    assert.ok(relYml.includes('gh release create'))
    assert.ok(!relYml.includes('39370e3970a6d050c480ffad7ff0ed4d3fdee5af'), 'Must not contain hallucinated setup-node SHA')
    const uses = [...relYml.matchAll(/uses:\s*([^\s#]+)/g)]
    assert.ok(uses.length >= 2)
    for (const u of uses) assert.match(u[1]!, /@[0-9a-f]{40}$/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
