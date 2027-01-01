/**
 * Regression suite for flagship community plugins (`community.git-worktree`, `community.literature`)
 * visibility, packaging path resolution, Electron & Linux VPS sidecar spawn, restart/upgrade
 * self-healing (incl. `keep_data` & `devMode`), featured->registry upgrade continuity,
 * prerelease SemVer/expired-index registry merge protection, `/preview` sourceId routing,
 * and path-traversal/symlink/manifest-validation security boundaries.
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import Fastify from 'fastify'
import {
  BUNDLED_FEATURED_PLUGIN_DIRS,
  BUNDLED_FEATURED_PLUGINS,
  DEFAULT_REGISTRY_SOURCE_ID,
  loadFeaturedManifestFromDir,
  PluginRegistryService,
  resolveFeaturedPluginDir,
} from '../src/kernel/plugins/registry.ts'
import { registerPluginKernelRoutes } from '../src/kernel/plugins/routes.ts'
import { satisfiesHostEngine } from '../src/kernel/plugins/semver.ts'
import { resolveSidecarSpawnCommand } from '../src/kernel/plugins/sidecar.ts'
import { resolveGitWorktreePluginDir } from '../src/plugins/community-git-worktree/index.ts'
import { resolveLiteraturePluginDir } from '../src/plugins/community-literature/index.ts'
import type { Db } from '../src/db/pool.ts'
import type { PluginManager } from '../src/kernel/plugins/manager.ts'
import type { PluginMcpGateway } from '../src/kernel/plugins/mcp-gateway.ts'
import type { PluginStorageService } from '../src/kernel/plugins/storage.ts'
import type { SidecarHostManager } from '../src/kernel/plugins/sidecar.ts'
import type { ToolEpochService } from '../src/kernel/plugins/tool-epochs.ts'

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)))

function writeStubManifest(dir: string, id: string, slug: string, version: string, extra: Record<string, unknown> = {}): void {
  mkdirSync(join(dir, 'web-dist'), { recursive: true })
  writeFileSync(
    join(dir, 'manifest.json'),
    JSON.stringify({
      id,
      slug,
      version,
      pluginApiVersion: '1.0',
      displayName: { zh: id, en: id },
      description: { zh: 'desc', en: 'desc' },
      engines: { anywhereai: '>=0.2.0-0' },
      distribution: { builtin: false, category: 'devtools' },
      runtime: {
        core: { kind: 'out-of-proc-sidecar', transport: 'stdio', command: 'node', args: ['./sidecar.mjs'] },
        web: { tier: 'sandboxed-webview', assetsDir: './web-dist' },
      },
      permissions: ['routes:http'],
      contributes: {},
      ...extra,
    }),
    'utf8',
  )
}

describe('Plugin Marketplace featured flagship plugins (community.git-worktree & community.literature)', () => {
  test('resolveFeaturedPluginDir resolves across monorepo, Linux server bundle, Electron packaged Desktop, and env override while blocking traversal, symlinks & CWD planting', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aa-featured-paths-'))
    try {
      // 1. Real monorepo layout (server/core/src and server/core/dist)
      for (const subdir of BUNDLED_FEATURED_PLUGIN_DIRS) {
        const fromSrc = resolveFeaturedPluginDir(subdir, { moduleDir: join(REPO_ROOT, 'server', 'core', 'src'), envDir: '' })
        assert.ok(fromSrc.resolvedDir, `monorepo src should resolve ${subdir}`)
        const fromDist = resolveFeaturedPluginDir(subdir, { moduleDir: join(REPO_ROOT, 'server', 'core', 'dist'), envDir: '' })
        assert.equal(fromDist.resolvedDir, fromSrc.resolvedDir)
      }

      // 2. Packaged Electron Desktop layout (`Resources/runtime/node_modules/@anywhereai/core/dist` -> 4 levels up to `runtime/plugins/*`)
      const desktopRt = join(tmp, 'desktop-app', 'Contents', 'Resources', 'runtime')
      const desktopCoreDist = join(desktopRt, 'node_modules', '@anywhereai', 'core', 'dist')
      mkdirSync(desktopCoreDist, { recursive: true })
      writeStubManifest(join(desktopRt, 'plugins', 'community-git-worktree'), 'community.git-worktree', 'gitwt', '1.0.0')
      writeStubManifest(join(desktopRt, 'plugins', 'community-literature'), 'community.literature', 'lit', '2.0.0')

      for (const subdir of BUNDLED_FEATURED_PLUGIN_DIRS) {
        const res = resolveFeaturedPluginDir(subdir, { moduleDir: desktopCoreDist, envDir: '' })
        assert.equal(res.resolvedDir, join(desktopRt, 'plugins', subdir), `Electron packaged layout must resolve ${subdir}`)
      }

      // 3. Packaged Linux Server bundle layout (`/opt/anywhereai/current/packages/core/dist` -> 3 levels up to `current/plugins/*`)
      const srvRoot = join(tmp, 'opt-anywhereai', 'current')
      const srvCoreDist = join(srvRoot, 'packages', 'core', 'dist')
      mkdirSync(srvCoreDist, { recursive: true })
      writeStubManifest(join(srvRoot, 'plugins', 'community-git-worktree'), 'community.git-worktree', 'gitwt', '1.0.0')
      const srvRes = resolveFeaturedPluginDir('community-git-worktree', { moduleDir: srvCoreDist, envDir: '' })
      assert.equal(srvRes.resolvedDir, join(srvRoot, 'plugins', 'community-git-worktree'))

      // 4. Explicit absolute AA_FEATURED_PLUGINS_DIR override works; relative/traversal envDir is ignored
      const customDir = join(tmp, 'custom-featured')
      writeStubManifest(join(customDir, 'community-literature'), 'community.literature', 'lit', '2.0.0')
      const envRes = resolveFeaturedPluginDir('community-literature', { moduleDir: tmp, envDir: customDir })
      assert.equal(envRes.resolvedDir, join(customDir, 'community-literature'))
      const relEnvRes = resolveFeaturedPluginDir('community-literature', { moduleDir: tmp, envDir: './relative/dir' })
      assert.equal(relEnvRes.resolvedDir, null)

      // 5. Security (P1-4): path traversal subdir, symlink escape, and untrusted CWD planting are rejected
      assert.equal(resolveFeaturedPluginDir('../etc', { moduleDir: srvCoreDist, envDir: '' }).resolvedDir, null)
      assert.equal(resolveFeaturedPluginDir('a/b', { moduleDir: srvCoreDist, envDir: '' }).resolvedDir, null)

      // Symlinked plugin dir pointing outside root MUST be rejected
      const outsidePlugin = join(tmp, 'outside-evil')
      writeStubManifest(outsidePlugin, 'community.literature', 'lit', '2.0.0')
      symlinkSync(outsidePlugin, join(srvRoot, 'plugins', 'community-literature'))
      assert.equal(resolveFeaturedPluginDir('community-literature', { moduleDir: srvCoreDist, envDir: '' }).resolvedDir, null)

      // Symlinked manifest.json inside plugin dir MUST be rejected
      const symManifestPlugin = join(srvRoot, 'plugins', 'sym-manifest')
      mkdirSync(symManifestPlugin, { recursive: true })
      symlinkSync(join(outsidePlugin, 'manifest.json'), join(symManifestPlugin, 'manifest.json'))
      assert.equal(resolveFeaturedPluginDir('sym-manifest', { moduleDir: srvCoreDist, envDir: '' }).resolvedDir, null)

      // Untrusted CWD planting MUST NOT be picked up when moduleDir is supplied (no explicit cwd)
      const plantedCwd = join(tmp, 'untrusted-cwd')
      writeStubManifest(join(plantedCwd, 'plugins', 'community-literature'), 'community.literature', 'lit', '2.0.0')
      const emptyCore = join(tmp, 'empty-core', 'a', 'b', 'c', 'dist')
      mkdirSync(emptyCore, { recursive: true })
      const prevCwd = process.cwd()
      try {
        process.chdir(plantedCwd)
        const noPlant = resolveFeaturedPluginDir('community-literature', { moduleDir: emptyCore, envDir: '' })
        assert.equal(noPlant.resolvedDir, null, 'must not fall back to process.cwd() when moduleDir is provided')
      } finally {
        process.chdir(prevCwd)
      }

      // 6. loadFeaturedManifestFromDir rejects anywhere.* (case-insensitive), builtin:true, wrong expectedId, invalid manifest, oversized manifest
      const badOfficial = join(tmp, 'bad-official')
      writeStubManifest(badOfficial, 'Anywhere.spoof', 'spoof', '1.0.0')
      assert.equal(loadFeaturedManifestFromDir(badOfficial), null)

      const badBuiltin = join(tmp, 'bad-builtin')
      writeStubManifest(badBuiltin, 'community.fake', 'fake', '1.0.0', { distribution: { builtin: true, category: 'devtools' } })
      assert.equal(loadFeaturedManifestFromDir(badBuiltin), null)

      const goodDir = join(tmp, 'good-expected')
      writeStubManifest(goodDir, 'community.git-worktree', 'gitwt', '1.0.0')
      assert.equal(loadFeaturedManifestFromDir(goodDir, { expectedId: 'community.literature' }), null)
      assert.ok(loadFeaturedManifestFromDir(goodDir, { expectedId: 'community.git-worktree' }))

      const badSchema = join(tmp, 'bad-schema')
      mkdirSync(badSchema, { recursive: true })
      writeFileSync(join(badSchema, 'manifest.json'), JSON.stringify({ id: 'community.broken', slug: 'INVALID SLUG!', version: '1.0.0' }))
      assert.equal(loadFeaturedManifestFromDir(badSchema), null)

      const hugeDir = join(tmp, 'huge-manifest')
      mkdirSync(hugeDir, { recursive: true })
      writeFileSync(join(hugeDir, 'manifest.json'), '{"pad":"' + 'a'.repeat(600 * 1024) + '"}')
      assert.equal(loadFeaturedManifestFromDir(hugeDir), null)

      // 7. Core bridge directory resolvers & BUNDLED_FEATURED_PLUGINS mapping
      assert.equal(BUNDLED_FEATURED_PLUGINS.length, 2)
      assert.ok(readFileSync(join(resolveGitWorktreePluginDir(), 'manifest.json'), 'utf8').includes('community.git-worktree'))
      assert.ok(readFileSync(join(resolveLiteraturePluginDir(), 'manifest.json'), 'utf8').includes('community.literature'))
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('buildDiscoverCatalog exposes both flagship plugins, blocks expired/incompatible registry hijack, and strips stale manifest on version bump', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aa-featured-discover-'))
    try {
      const orcaFeat = loadFeaturedManifestFromDir(join(REPO_ROOT, 'plugins', 'community-git-worktree'), { expectedId: 'community.git-worktree' })
      const litFeat = loadFeaturedManifestFromDir(join(REPO_ROOT, 'plugins', 'community-literature'), { expectedId: 'community.literature' })
      assert.ok(orcaFeat && litFeat, 'both flagship featured manifests must load')
      assert.equal(satisfiesHostEngine('0.2.0-dev.2', orcaFeat.manifest.engines?.anywhereai), true)
      assert.equal(satisfiesHostEngine('0.2.0-dev.2', litFeat.manifest.engines?.anywhereai), true)
      assert.equal(satisfiesHostEngine('0.2.0', orcaFeat.manifest.engines?.anywhereai), true)
      assert.equal(satisfiesHostEngine('0.2.0', litFeat.manifest.engines?.anywhereai), true)

      const fakeNow = Date.parse('2026-12-24T12:00:00Z')
      let officialIndex: Record<string, unknown> | null = null
      const mockDb = {
        async query(sql: string) {
          if (sql.includes('FROM plugin_registry_sources')) {
            return {
              rows: [
                {
                  source_id: DEFAULT_REGISTRY_SOURCE_ID,
                  name: 'AnywhereAI Official Registry',
                  base_url: 'https://registry.anywhereai.dev/v1/',
                  public_keys_json: {},
                  mirror_urls_json: [],
                  enabled: true,
                  is_default: true,
                  last_index_serial: officialIndex ? 1 : 0,
                  last_revoked_serial: 0,
                  last_revoked_etag: null,
                  last_revoked_json: null,
                  last_revoked_expires_at: null,
                  last_index_json: officialIndex,
                  last_synced_at: null,
                  last_error: null,
                  created_at: 1,
                  updated_at: 1,
                },
              ],
            }
          }
          return { rows: [] }
        },
      } as unknown as Db

      const mockPlugins = {
        listPlugins: () => [],
        getPlugin: () => undefined,
        getBuiltinRegistration: () => undefined,
        isEnabled: () => false,
        getActiveDependents: () => [],
      } as unknown as PluginManager

      const reg = new PluginRegistryService({
        db: mockDb,
        plugins: mockPlugins,
        storage: {} as PluginStorageService,
        dataDir: tmp,
        hostVersion: '0.2.0-dev.2',
        now: () => fakeNow,
      })
      reg.registerFeaturedPlugin(orcaFeat)
      reg.registerFeaturedPlugin(litFeat)

      // 1. Offline / unsynced registry: both flagship plugins MUST appear in Discover!
      const offline = await reg.buildDiscoverCatalog({})
      const ids = offline.items.map((i) => i.id)
      assert.ok(ids.includes('community.git-worktree'), 'community.git-worktree must be visible in Discover')
      assert.ok(ids.includes('community.literature'), 'community.literature must be visible in Discover')
      for (const id of ['community.git-worktree', 'community.literature']) {
        const it = offline.items.find((x) => x.id === id)!
        assert.equal(it.origin, 'featured')
        assert.equal(it.sourceId, 'featured-local')
        assert.equal(it.compatibleWithHost, true)
        assert.ok(it.manifest?.presentation, `${id} should carry rich presentation metadata`)
      }

      // 2. P0-2: Expired cached Official Registry index MUST NOT overwrite compatible bundled featured plugins
      officialIndex = {
        schemaVersion: '1.0',
        serial: 1,
        generatedAt: '2026-12-21T00:00:00Z',
        expiresAt: '2026-12-23T00:00:00Z', // expired before fakeNow
        keyId: 'aa-reg-2026-v1',
        plugins: [
          {
            id: 'community.literature',
            slug: 'lit',
            trustTier: 'verified',
            capabilityTier: 'high_risk_human_gate',
            latestVersion: '2.0.0',
            channels: { stable: '2.0.0', prerelease: '2.0.0' },
            reviewed: true,
            metaPath: 'plugins/community.literature.json',
            detailSha256: '1'.repeat(64),
            detailSize: 100,
            categories: ['research'],
            tags: ['papers'],
            engines: { anywhereai: '>=0.2.0-0' },
          },
        ],
      }
      const expiredMerge = await reg.buildDiscoverCatalog({})
      assert.equal(expiredMerge.items.find((x) => x.id === 'community.literature')!.origin, 'featured')

      // 3. Fresh Official Registry index:
      //    - incompatible `>=0.2.0` entry must NOT degrade compatible featured `community.git-worktree`
      //    - compatible same-version `2.0.0` promotes `community.literature` AND preserves manifest presentation & homepage
      //    - compatible version-bumped `3.0.0` promotes WITHOUT inheriting stale `2.0.0` manifest (P1-2)
      officialIndex = {
        schemaVersion: '1.0',
        serial: 2,
        generatedAt: '2026-12-24T00:00:00Z',
        expiresAt: '2026-12-26T00:00:00Z',
        keyId: 'aa-reg-2026-v1',
        plugins: [
          {
            id: 'community.git-worktree',
            slug: 'gitwt',
            trustTier: 'verified',
            capabilityTier: 'high_risk_human_gate',
            latestVersion: '1.0.0',
            channels: { stable: '1.0.0', prerelease: '1.0.0' },
            reviewed: true,
            metaPath: 'plugins/community.git-worktree.json',
            detailSha256: '0'.repeat(64),
            detailSize: 100,
            categories: ['devtools'],
            tags: ['git'],
            engines: { anywhereai: '>=0.2.0' },
          },
          {
            id: 'community.literature',
            slug: 'lit',
            trustTier: 'verified',
            capabilityTier: 'high_risk_human_gate',
            latestVersion: '2.0.0',
            channels: { stable: '2.0.0', prerelease: '2.0.0' },
            reviewed: true,
            metaPath: 'plugins/community.literature.json',
            detailSha256: '1'.repeat(64),
            detailSize: 100,
            categories: ['research'],
            tags: ['papers'],
            engines: { anywhereai: '>=0.2.0-0' },
          },
        ],
      }

      const merged = await reg.buildDiscoverCatalog({})
      const gitAfter = merged.items.find((x) => x.id === 'community.git-worktree')!
      assert.equal(gitAfter.origin, 'featured')
      assert.equal(gitAfter.compatibleWithHost, true)

      const litSameVer = merged.items.find((x) => x.id === 'community.literature')!
      assert.equal(litSameVer.origin, 'registry')
      assert.equal(litSameVer.trustTier, 'verified')
      assert.ok(litSameVer.manifest?.presentation, 'same-version promotion preserves manifest presentation')
      assert.ok(litSameVer.homepage, 'promotion preserves homepage fallback')

      // Now bump official registry version to 3.0.0 -> MUST NOT attach stale 2.0.0 manifest
      ;(officialIndex['plugins'] as Array<Record<string, unknown>>)[1]!['latestVersion'] = '3.0.0'
      ;(officialIndex['plugins'] as Array<Record<string, unknown>>)[1]!['channels'] = { stable: '3.0.0', prerelease: '3.0.0' }
      const mergedBumped = await reg.buildDiscoverCatalog({})
      const litBumped = mergedBumped.items.find((x) => x.id === 'community.literature')!
      assert.equal(litBumped.origin, 'registry')
      assert.equal(litBumped.version, '3.0.0')
      assert.equal(litBumped.manifest, undefined, 'version-bumped registry entry must not carry stale bundled manifest')

      // 4. P0-2: /preview `sourceId` routing symmetry (explicit featured-local works even after registry sync; explicit official never silently previews featured-local)
      const app = Fastify()
      registerPluginKernelRoutes(app, {
        plugins: mockPlugins,
        epochs: {} as ToolEpochService,
        gateway: {} as PluginMcpGateway,
        registry: reg,
        clientAuth: async () => ({ kind: 'admin' }),
        chiefOrClientAuth: async () => ({ kind: 'admin' }),
        audit: async () => undefined,
        resolveSessionInfo: async () => null,
      })
      const featPrevRes = await app.inject({
        method: 'POST',
        url: '/api/v1/plugins/marketplace/preview',
        payload: { pluginId: 'community.literature', sourceId: 'featured-local' },
      })
      assert.equal(featPrevRes.statusCode, 200)
      assert.equal(featPrevRes.json().preview.origin, 'featured')

      // Explicit `sourceId: 'official'` for `community.git-worktree` (whose discover origin is 'featured') MUST NOT silently preview featured-local
      const officialExplicitRes = await app.inject({
        method: 'POST',
        url: '/api/v1/plugins/marketplace/preview',
        payload: { pluginId: 'community.git-worktree', sourceId: 'official' },
      })
      assert.notEqual(officialExplicitRes.statusCode, 200, 'explicit sourceId=official must route to registry verifier, not silently preview featured-local')
      await app.close()
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('P0-1: featured-local install transitions smoothly to signed Official Registry without E_OWNERSHIP_CHANGED, while pinned registry repo drift still fails closed', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aa-featured-upgrade-'))
    try {
      let currentProv: Record<string, unknown> | null = {
        plugin_id: 'community.git-worktree',
        source_type: 'registry',
        source_id: 'featured-local',
        repo: 'Fanzy27/anywhereai-plugins',
        github_repo_id: null,
        github_owner_id: null,
        maintainer_user_ids_json: [],
        installed_version: '1.0.0',
        asset_sha256: null,
        detail_sha256: null,
        manifest_sha256: null,
        capability_tier: 'high_risk_human_gate',
        reviewed_version: '1.0.0',
        sideloaded: false,
        installed_dir: null,
        installed_at: 1,
        updated_at: 1,
      }
      const mockDb = {
        async query(sql: string) {
          if (sql.includes('FROM plugin_provenance')) {
            return { rows: currentProv ? [currentProv] : [] }
          }
          return { rows: [] }
        },
      } as unknown as Db
      const reg = new PluginRegistryService({
        db: mockDb,
        plugins: {} as PluginManager,
        storage: {} as PluginStorageService,
        dataDir: tmp,
        hostVersion: '0.2.0',
      })
      const detail = {
        id: 'community.git-worktree',
        slug: 'gitwt',
        repo: 'Fanzy27/anywhereai-plugin-git-worktree',
        githubRepoId: 894123456,
        githubOwnerId: 41234567,
        trustTier: 'verified' as const,
        maintainers: [{ github: 'Fanzy27', githubUserId: 41234567 }],
        latestVersion: '1.0.1',
        versions: [
          {
            version: '1.0.1',
            pluginApiVersion: '1.0',
            assetUrl: 'https://github.com/Fanzy27/anywhereai-plugin-git-worktree/releases/download/v1.0.1/gitwt-1.0.1.aaplug',
            assetSha256: 'a'.repeat(64),
            releaseAuthorUserId: 41234567,
            reviewed: true,
          },
        ],
      }

      // 1. Unpinned `featured-local` provenance -> allowed to establish initial pinned provenance on Official Registry upgrade!
      await assert.doesNotReject(() =>
        (reg as unknown as {
          assertImmutableOwnershipContinuity: (id: string, d: typeof detail, v: (typeof detail.versions)[0]) => Promise<void>
        }).assertImmutableOwnershipContinuity('community.git-worktree', detail, detail.versions[0]!),
      )

      // 2. Once pinned to Official Registry provenance, repo rename/drift MUST STILL fail closed with E_OWNERSHIP_CHANGED!
      currentProv = {
        ...currentProv,
        source_id: 'official',
        repo: 'Fanzy27/other-repo',
        github_repo_id: 894123456,
        github_owner_id: 41234567,
        maintainer_user_ids_json: [41234567],
      }
      await assert.rejects(
        () =>
          (reg as unknown as {
            assertImmutableOwnershipContinuity: (id: string, d: typeof detail, v: (typeof detail.versions)[0]) => Promise<void>
          }).assertImmutableOwnershipContinuity('community.git-worktree', detail, detail.versions[0]!),
        (err: { code?: string }) => err.code === 'E_OWNERSHIP_CHANGED',
      )
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('P1-3: PluginRegistryService.bootstrap self-heals kept & active featured-local plugins, repairs missing placements, and preserves devMode placements', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aa-featured-heal-'))
    try {
      const newLitDir = join(tmp, 'release-new', 'plugins', 'community-literature')
      const newGitDir = join(tmp, 'release-new', 'plugins', 'community-git-worktree')
      writeStubManifest(newLitDir, 'community.literature', 'lit', '2.0.0')
      writeStubManifest(newGitDir, 'community.git-worktree', 'gitwt', '1.0.0')
      const litFeat = loadFeaturedManifestFromDir(newLitDir)!
      const gitFeat = loadFeaturedManifestFromDir(newGitDir)!
      const missingOldDir = join(tmp, 'release-old-deleted', 'plugins', 'community-literature')

      const updatedProvenanceDirs: Array<{ id: string; dir: string }> = []
      const configuredPlacements: Array<{ id: string; meta: Record<string, unknown> }> = []
      const webAssetsSet = new Map<string, string>()

      const mockDb = {
        async query(sql: string, params?: unknown[]) {
          if (sql.includes('SELECT * FROM plugin_registry_sources WHERE source_id = $1')) {
            return {
              rows: [
                {
                  source_id: DEFAULT_REGISTRY_SOURCE_ID,
                  name: 'Official',
                  base_url: 'https://registry.anywhereai.dev/v1/',
                  public_keys_json: {},
                  mirror_urls_json: [],
                  enabled: true,
                  is_default: true,
                  last_index_serial: 0,
                  last_revoked_serial: 0,
                  last_revoked_etag: null,
                  last_revoked_json: null,
                  last_revoked_expires_at: null,
                  last_index_json: null,
                  last_synced_at: null,
                  last_error: null,
                  created_at: 1,
                  updated_at: 1,
                },
              ],
            }
          }
          if (sql.includes('SELECT * FROM plugin_provenance')) {
            return {
              rows: [
                // 1) Archived `keep_data` plugin with missing old dir AND null placement -> must heal & create placement + webAssetsDir
                {
                  plugin_id: 'community.literature',
                  source_type: 'registry',
                  source_id: 'featured-local',
                  repo: null,
                  github_repo_id: null,
                  github_owner_id: null,
                  maintainer_user_ids_json: [],
                  installed_version: '2.0.0',
                  asset_sha256: null,
                  detail_sha256: null,
                  manifest_sha256: null,
                  capability_tier: 'high_risk_human_gate',
                  reviewed_version: '2.0.0',
                  sideloaded: false,
                  installed_dir: missingOldDir,
                  installed_at: 1,
                  updated_at: 1,
                },
                // 2) Active plugin running in `devMode: true` -> sidecar placement MUST NOT be overwritten
                {
                  plugin_id: 'community.git-worktree',
                  source_type: 'registry',
                  source_id: 'featured-local',
                  repo: null,
                  github_repo_id: null,
                  github_owner_id: null,
                  maintainer_user_ids_json: [],
                  installed_version: '1.0.0',
                  asset_sha256: null,
                  detail_sha256: null,
                  manifest_sha256: null,
                  capability_tier: 'high_risk_human_gate',
                  reviewed_version: '1.0.0',
                  sideloaded: false,
                  installed_dir: missingOldDir,
                  installed_at: 1,
                  updated_at: 1,
                },
              ],
            }
          }
          if (sql.includes('UPDATE plugin_provenance SET installed_dir')) {
            updatedProvenanceDirs.push({ id: String(params?.[0]), dir: String(params?.[1]) })
          }
          return { rows: [] }
        },
      } as unknown as Db

      const mockPlugins = {
        getPlugin: (id: string) => {
          if (id === 'community.literature') {
            return {
              pluginId: 'community.literature',
              version: '2.0.0',
              installed: false,
              dataState: 'kept',
              trustTier: 'community_local',
              builtin: false,
              runtimeKind: 'out-of-proc-sidecar',
              manifest: litFeat.manifest,
            }
          }
          if (id === 'community.git-worktree') {
            return {
              pluginId: 'community.git-worktree',
              version: '1.0.0',
              installed: true,
              dataState: 'active',
              trustTier: 'community_local',
              builtin: false,
              runtimeKind: 'out-of-proc-sidecar',
              manifest: gitFeat.manifest,
            }
          }
          return undefined
        },
        setPluginWebAssetsDir: (id: string, dir: string) => {
          webAssetsSet.set(id, dir)
        },
      } as unknown as PluginManager

      const mockSidecars = {
        stop: async () => undefined,
        getPlacement: async (id: string) => {
          if (id === 'community.literature') return null // missing placement row
          if (id === 'community.git-worktree') return { meta: { devDir: '/dev/git-worktree', devMode: true } }
          return null
        },
        configurePlacement: async (id: string, input: { meta?: Record<string, unknown> }) => {
          configuredPlacements.push({ id, meta: input.meta ?? {} })
        },
      } as unknown as SidecarHostManager

      const reg = new PluginRegistryService({
        db: mockDb,
        plugins: mockPlugins,
        storage: {} as PluginStorageService,
        sidecars: mockSidecars,
        dataDir: tmp,
        hostVersion: '0.2.0',
      })
      reg.registerFeaturedPlugin(litFeat)
      reg.registerFeaturedPlugin(gitFeat)
      await reg.bootstrap()

      assert.ok(updatedProvenanceDirs.some((u) => u.id === 'community.literature' && u.dir === litFeat.sourceDir))
      assert.equal(webAssetsSet.get('community.literature'), join(litFeat.sourceDir!, 'web-dist'), 'keep_data plugin must rehydrate webAssetsDir on boot')
      assert.ok(
        configuredPlacements.some((c) => c.id === 'community.literature' && c.meta['installedDir'] === litFeat.sourceDir),
        'missing placement for featured-local plugin must be recreated',
      )
      assert.equal(
        configuredPlacements.some((c) => c.id === 'community.git-worktree'),
        false,
        'devMode: true placement must NOT be clobbered by bootstrap self-healing',
      )
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('P1-4: PluginRegistryService.bootstrap refreshes stale featured-local manifests on upgrade without clobbering devMode or user config', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aa-featured-manifest-refresh-'))
    try {
      const gitDir = join(tmp, 'plugins', 'community-git-worktree')
      writeStubManifest(gitDir, 'community.git-worktree', 'gitwt', '1.0.0')
      const litDir = join(tmp, 'plugins', 'community-literature')
      writeStubManifest(litDir, 'community.literature', 'lit', '2.0.0')
      const gitFeat = loadFeaturedManifestFromDir(gitDir)!
      const litFeat = loadFeaturedManifestFromDir(litDir)!

      const staleGitManifest = {
        ...gitFeat.manifest,
        description: { zh: '旧版 9 工具清单', en: 'Legacy 9-tool manifest' },
      }
      const staleLitManifest = {
        ...litFeat.manifest,
        description: { zh: 'devMode 本地覆盖清单', en: 'devMode local override' },
      }
      const refreshedCalls: Array<{ id: string; descEn: string }> = []

      const mockDb = {
        async query(sql: string) {
          if (sql.includes('SELECT * FROM plugin_registry_sources WHERE source_id = $1')) {
            return {
              rows: [
                {
                  source_id: DEFAULT_REGISTRY_SOURCE_ID,
                  name: 'Official',
                  base_url: 'https://registry.anywhereai.dev/v1/',
                  public_keys_json: {},
                  mirror_urls_json: [],
                  enabled: true,
                  is_default: true,
                  last_index_serial: 0,
                  last_revoked_serial: 0,
                  last_revoked_etag: null,
                  last_revoked_json: null,
                  last_revoked_expires_at: null,
                  last_index_json: null,
                  last_synced_at: null,
                  last_error: null,
                  created_at: 1,
                  updated_at: 1,
                },
              ],
            }
          }
          if (sql.includes('SELECT * FROM plugin_provenance')) {
            return {
              rows: [
                {
                  plugin_id: 'community.git-worktree',
                  source_type: 'registry',
                  source_id: 'featured-local',
                  repo: null,
                  github_repo_id: null,
                  github_owner_id: null,
                  maintainer_user_ids_json: [],
                  installed_version: '1.0.0',
                  asset_sha256: null,
                  detail_sha256: null,
                  manifest_sha256: null,
                  capability_tier: 'high_risk_human_gate',
                  reviewed_version: '1.0.0',
                  sideloaded: false,
                  installed_dir: gitDir,
                  installed_at: 1,
                  updated_at: 1,
                },
                {
                  plugin_id: 'community.literature',
                  source_type: 'registry',
                  source_id: 'featured-local',
                  repo: null,
                  github_repo_id: null,
                  github_owner_id: null,
                  maintainer_user_ids_json: [],
                  installed_version: '2.0.0',
                  asset_sha256: null,
                  detail_sha256: null,
                  manifest_sha256: null,
                  capability_tier: 'high_risk_human_gate',
                  reviewed_version: '2.0.0',
                  sideloaded: false,
                  installed_dir: litDir,
                  installed_at: 1,
                  updated_at: 1,
                },
              ],
            }
          }
          return { rows: [] }
        },
      } as unknown as Db

      const mockPlugins = {
        getPlugin: (id: string) => {
          if (id === 'community.git-worktree') {
            return {
              pluginId: 'community.git-worktree',
              version: '1.0.0',
              installed: true,
              enabled: false,
              dataState: 'active',
              trustTier: 'community_local',
              builtin: false,
              runtimeKind: 'out-of-proc-sidecar',
              config: { baseBranch: 'develop' },
              manifest: staleGitManifest,
            }
          }
          if (id === 'community.literature') {
            return {
              pluginId: 'community.literature',
              version: '2.0.0',
              installed: true,
              enabled: true,
              dataState: 'active',
              trustTier: 'community_local',
              builtin: false,
              runtimeKind: 'out-of-proc-sidecar',
              config: {},
              manifest: staleLitManifest,
            }
          }
          return undefined
        },
        refreshInstalledManifest: async (id: string, manifest: typeof gitFeat.manifest) => {
          const descEn = typeof manifest.description === 'string' ? manifest.description : manifest.description.en
          refreshedCalls.push({ id, descEn })
          return {
            pluginId: id,
            version: manifest.version,
            installed: true,
            enabled: false,
            dataState: 'active',
            trustTier: 'community_local',
            builtin: false,
            runtimeKind: 'out-of-proc-sidecar',
            config: { baseBranch: 'develop' },
            manifest,
          }
        },
        setPluginWebAssetsDir: () => undefined,
      } as unknown as PluginManager

      const mockSidecars = {
        stop: async () => undefined,
        getPlacement: async (id: string) => {
          if (id === 'community.git-worktree') return { meta: { installedDir: gitDir, devMode: false } }
          if (id === 'community.literature') return { meta: { devDir: '/dev/lit', devMode: true } }
          return null
        },
        configurePlacement: async () => undefined,
      } as unknown as SidecarHostManager

      const reg = new PluginRegistryService({
        db: mockDb,
        plugins: mockPlugins,
        storage: {} as PluginStorageService,
        sidecars: mockSidecars,
        dataDir: tmp,
        hostVersion: '0.2.0',
      })
      reg.registerFeaturedPlugin(gitFeat)
      reg.registerFeaturedPlugin(litFeat)
      await reg.bootstrap()

      assert.equal(refreshedCalls.length, 1, 'only non-devMode stale featured plugin should refresh')
      assert.equal(refreshedCalls[0]!.id, 'community.git-worktree')
      const expectedDescEn = typeof gitFeat.manifest.description === 'string'
        ? gitFeat.manifest.description
        : gitFeat.manifest.description.en
      assert.equal(refreshedCalls[0]!.descEn, expectedDescEn)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('P1-1: resolveSidecarSpawnCommand resolves node/node.exe to process.execPath on both Linux VPS and Electron', () => {
    const baseEnv = { AA_PLUGIN_ID: 'community.git-worktree' }
    const electronRes = resolveSidecarSpawnCommand('node', baseEnv, {
      execPath: '/Applications/AnywhereAI.app/Contents/Frameworks/AnywhereAI Helper.app/Contents/MacOS/AnywhereAI Helper',
      isElectron: true,
    })
    assert.equal(
      electronRes.command,
      '/Applications/AnywhereAI.app/Contents/Frameworks/AnywhereAI Helper.app/Contents/MacOS/AnywhereAI Helper',
    )
    assert.equal(electronRes.env['ELECTRON_RUN_AS_NODE'], '1')
    assert.equal(baseEnv['ELECTRON_RUN_AS_NODE' as keyof typeof baseEnv], undefined, 'must not mutate input env')

    const linuxServerRes = resolveSidecarSpawnCommand('node', baseEnv, {
      execPath: '/opt/anywhereai/runtime/current-bin/node',
      isElectron: false,
    })
    assert.equal(linuxServerRes.command, '/opt/anywhereai/runtime/current-bin/node')
    assert.equal(linuxServerRes.env['ELECTRON_RUN_AS_NODE'], undefined)

    const winRes = resolveSidecarSpawnCommand('node.exe', baseEnv, {
      execPath: 'C:\\Program Files\\AnywhereAI\\AnywhereAI.exe',
      isElectron: true,
    })
    assert.equal(winRes.command, 'C:\\Program Files\\AnywhereAI\\AnywhereAI.exe')
    assert.equal(winRes.env['ELECTRON_RUN_AS_NODE'], '1')

    const customBin = resolveSidecarSpawnCommand('/usr/bin/python3', baseEnv, { execPath: '/Applications/App', isElectron: true })
    assert.equal(customBin.command, '/usr/bin/python3')
    assert.equal(customBin.env['ELECTRON_RUN_AS_NODE'], undefined)
  })
})
