import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { definePlugin, validatePluginManifest } from '../src/index.ts'
import { literaturePlugin } from '../../../plugins/community-literature/index.ts'
import { gitWorktreePlugin } from '../../../plugins/community-git-worktree/index.ts'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '../../..')

describe('0.2.0 Phase 3 Plugin SDK & flagship community plugins', () => {
  test('community.literature v2.0.0 manifest matches checked-in manifest.json and routes paper:// to sidebar workbench', () => {
    const diskManifest = JSON.parse(readFileSync(resolve(repoRoot, 'plugins/community-literature/manifest.json'), 'utf8'))
    assert.deepEqual(diskManifest, literaturePlugin.manifest)
    assert.equal(literaturePlugin.trustTier, 'community_local')
    assert.equal(literaturePlugin.manifest.id, 'community.literature')
    assert.equal(literaturePlugin.manifest.version, '2.0.0')
    assert.equal(literaturePlugin.manifest.distribution?.builtin, false)
    assert.equal(literaturePlugin.manifest.engines?.anywhereai, '>=0.2.0-0')
    assert.equal(literaturePlugin.manifest.contributes.ui?.navItems?.[0]?.route, 'p/lit/library')
    assert.equal(literaturePlugin.manifest.contributes.ui?.workspaceViewers?.length ?? 0, 0)
    assert.equal(literaturePlugin.manifest.contributes.ui?.inspectorTabs?.length ?? 0, 0)
    assert.equal(literaturePlugin.manifest.contributes.ui?.linkSchemes?.[0]?.scheme, 'paper')
    assert.deepEqual(literaturePlugin.manifest.contributes.ui?.linkSchemes?.[0]?.onClick, {
      kind: 'navigate',
      routeTemplate: '#/p/lit/library/:id',
    })
    for (const tool of literaturePlugin.manifest.contributes.tools ?? []) {
      const wire = `mcp__aa__${literaturePlugin.manifest.slug}_${tool.name}`
      assert.ok(wire.length <= 64, `wire tool name ${wire} exceeds 64 chars`)
    }
  })

  test('community.git-worktree v1.0.0 upgrades to sandboxed-webview Diff with replacesCoreTab: "changes", SDUI fallback & slimmed 4-tool surface', () => {
    const diskManifest = JSON.parse(readFileSync(resolve(repoRoot, 'plugins/community-git-worktree/manifest.json'), 'utf8'))
    assert.deepEqual(diskManifest, gitWorktreePlugin.manifest)
    assert.equal(gitWorktreePlugin.trustTier, 'community_local')
    assert.equal(gitWorktreePlugin.manifest.id, 'community.git-worktree')
    assert.equal(gitWorktreePlugin.manifest.slug, 'gitwt')
    assert.equal(gitWorktreePlugin.manifest.version, '1.0.0')
    assert.equal(gitWorktreePlugin.manifest.distribution?.builtin, false)
    assert.equal(gitWorktreePlugin.manifest.engines?.anywhereai, '>=0.2.0-0')
    assert.equal(gitWorktreePlugin.manifest.runtime.web?.tier, 'sandboxed-webview')
    const tab = gitWorktreePlugin.manifest.contributes.ui?.inspectorTabs?.find((t) => t.id === 'worktree-pr')
    assert.ok(tab)
    assert.equal(tab.replacesCoreTab, 'changes')
    assert.equal(tab.view?.tier, 'sandboxed-webview')
    assert.equal(tab.view?.entry, 'worktree-diff.html')
    assert.ok(tab.view?.mobileFallback, 'must preserve closed 16-primitive sdui/1 mobileFallback')
    assert.equal(gitWorktreePlugin.manifest.contributes.ui?.linkSchemes?.[0]?.scheme, 'worktree')
    const tools = gitWorktreePlugin.manifest.contributes.tools ?? []
    assert.deepEqual(
      tools.map((t) => t.name),
      ['pr_context', 'post_review_comment', 'submit_pr_verdict', 'push_branch'],
    )
    for (const tool of tools) {
      const wire = `mcp__aa__${gitWorktreePlugin.manifest.slug}_${tool.name}`
      assert.ok(wire.length <= 64, `wire tool name ${wire} exceeds 64 chars`)
    }
  })

  test('SDK validatePluginManifest rejects dangerous linkSchemes and webview path traversal', () => {
    assert.throws(() => {
      definePlugin({
        trustTier: 'community_local',
        manifest: {
          id: 'community.bad-scheme',
          slug: 'badsc',
          version: '1.0.0',
          pluginApiVersion: '0.3-rc',
          displayName: 'Bad',
          description: 'Bad',
          author: { name: 'Attacker' },
          license: 'MIT',
          icon: 'x',
          engines: { anywhereai: '>=0.2.0-0' },
          runtime: { core: { kind: 'none' } },
          permissions: [],
          contributes: {
            ui: {
              linkSchemes: [{ scheme: 'javascript', icon: 'x', onClick: { kind: 'open_viewer', viewerId: 'v1' } }],
            },
          },
        },
      })
    })

    assert.throws(() => {
      validatePluginManifest({
        id: 'community.bad-webview',
        slug: 'badwv',
        version: '1.0.0',
        pluginApiVersion: '0.3-rc',
        displayName: 'Bad',
        description: 'Bad',
        author: { name: 'Attacker' },
        license: 'MIT',
        icon: 'x',
        engines: { anywhereai: '>=0.2.0-0' },
        runtime: { core: { kind: 'none' } },
        permissions: [],
        contributes: {
          ui: {
            workspaceViewers: [{
              id: 'v1',
              title: 'V1',
              icon: 'x',
              resourceSchemes: ['paper'],
              view: { tier: 'sandboxed-webview', entry: '../../etc/passwd' },
            }],
          },
        },
      })
    })
  })
})
