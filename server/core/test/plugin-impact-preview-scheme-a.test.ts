/**
 * Zero-PG unit tests for:
 *  - Scheme A AI-Native Pre-Install Impact Preview DTO (`PluginRegistryService.computeInstallImpactPreview`)
 *    on the renamed & slimmed `community.git-worktree` (`gitwt`) manifest
 *  - Idempotent SQL migration `0108_rename_git_worktree_plugin.sql` structural invariants
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Db } from '../src/db/pool.ts'
import { PluginManager } from '../src/kernel/plugins/manager.ts'
import type { PluginStorageService } from '../src/kernel/plugins/storage.ts'
import { PluginRegistryService } from '../src/kernel/plugins/registry.ts'
import { loadGitWorktreeManifest, GIT_WORKTREE_PLUGIN_ID } from '../src/plugins/community-git-worktree/index.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))

function makeStubRegistryService(): PluginRegistryService {
  const stubDb = {} as unknown as Db
  const stubPlugins = {
    getPlugin: () => undefined,
    isEnabled: () => false,
    listBuiltins: () => [],
    getBuiltin: () => undefined,
  } as unknown as PluginManager
  const stubStorage = {} as unknown as PluginStorageService
  return new PluginRegistryService({
    db: stubDb,
    plugins: stubPlugins,
    storage: stubStorage,
    dataDir: '/tmp/aa-scheme-a-unit-test',
    hostVersion: '0.2.0',
  })
}

test('computeInstallImpactPreview outputs Scheme A enriched bilingual DTO for renamed & slimmed community.git-worktree', () => {
  const registry = makeStubRegistryService()
  const manifest = loadGitWorktreeManifest()
  const preview = registry.computeInstallImpactPreview(manifest, {
    trustTier: 'community_local',
    origin: 'featured',
    reviewed: true,
  })

  // 1. Neutral naming & zero orcagit leakage
  assert.equal(preview.pluginId, GIT_WORKTREE_PLUGIN_ID)
  assert.equal(preview.pluginId, 'community.git-worktree')
  assert.equal(preview.slug, 'gitwt')
  assert.equal(preview.icon, 'git-branch')
  assert.equal(JSON.stringify(preview).toLowerCase().includes('orcagit'), false)
  assert.equal(JSON.stringify(preview).toLowerCase().includes('orca-git'), false)

  // 2. Plain-language presentation & UI summary
  assert.ok(preview.presentation?.highlights && preview.presentation.highlights.length >= 2)
  assert.ok(preview.uiSummary && preview.uiSummary.inspectorTabs >= 1 && preview.uiSummary.draftOptions >= 1)

  // 3. Slimmed 4-tool surface: 1 regular user-session tool (push_branch) + 3 bot-only tools
  assert.equal(preview.tools.length, 4)
  assert.deepEqual(
    preview.tools.map((t) => t.wireName),
    [
      'mcp__aa__gitwt_pr_context',
      'mcp__aa__gitwt_post_review_comment',
      'mcp__aa__gitwt_submit_pr_verdict',
      'mcp__aa__gitwt_push_branch',
    ],
  )
  assert.equal(preview.toolBudget.userSessionToolCount, 1)
  assert.equal(preview.toolBudget.botOnlyToolCount, 3)
  assert.ok(
    typeof preview.toolBudget.userSessionTokenBudgetPercent === 'number'
      && preview.toolBudget.userSessionTokenBudgetPercent <= 5,
    `expected userSessionTokenBudgetPercent <= 5, got ${String(preview.toolBudget.userSessionTokenBudgetPercent)}`,
  )

  // 4. Concise prompt budget (<= 90 tokens) with truncated preview template
  assert.equal(preview.prompts.length, 1)
  assert.equal(preview.prompts[0]!.id, 'git-worktree-discipline')
  assert.equal(preview.prompts[0]!.maxTokens, 90)
  assert.ok(preview.prompts[0]!.template)

  // 5. Enriched Bot template metadata for Scheme A drawer
  assert.equal(preview.botTemplates.length, 1)
  const bot = preview.botTemplates[0]!
  assert.equal(bot.templateId, 'community.git-worktree:reviewer')
  assert.equal(bot.headless, true)
  assert.equal(bot.enforcedNativeToolPolicy, 'readonly_sandbox')
  assert.equal(bot.enforcedAllowExternalMcpRelay, false)
  assert.ok(bot.role)
  assert.ok(bot.promptPreview)
  assert.deepEqual(bot.grantedPluginTools, ['pr_context', 'post_review_comment', 'submit_pr_verdict'])
  assert.ok(bot.triggers?.some((tr) => tr.kind === 'event' && tr.eventName === 'gitwt:pr.opened'))

  // 6. Localized bilingual riskWarningItems (no raw English sentences in zh)
  const codes = preview.riskWarningItems.map((it) => it.code)
  assert.ok(codes.includes('high_capability'))
  assert.ok(codes.includes('outbound_domains'))
  assert.ok(codes.includes('user_session_injection'))
  assert.ok(codes.includes('local_sidecar_exec'))
  for (const item of preview.riskWarningItems) {
    assert.ok(typeof item.title === 'object' && item.title.zh.length > 0 && item.title.en.length > 0)
    assert.ok(typeof item.detail === 'object' && item.detail.zh.length > 0 && item.detail.en.length > 0)
    assert.equal(/High-capability plugin:|Outbound network domains requested:|Requests local device sidecar/.test(item.title.zh), false)
    assert.equal(/High-capability plugin:|Outbound network domains requested:|Requests local device sidecar/.test(item.detail.zh), false)
  }

  // 7. Fail-closed sidecar local execution & risk confirmation flags
  assert.equal(preview.sidecar.requiresLocalExecConfirmation, true)
  assert.equal(preview.requiresRiskConfirmation, true)
  assert.equal(preview.privacyStatement.sensitiveSessionBlocked, true)
})

test('0108_rename_git_worktree_plugin.sql is idempotent and respects FK ordering before deleting legacy parent', () => {
  const sqlPath = join(__dirname, '..', 'migrations', '0108_rename_git_worktree_plugin.sql')
  const sql = readFileSync(sqlPath, 'utf8')

  // Must insert new parent row BEFORE updating FK child tables and BEFORE deleting legacy parent row
  const insertParentIdx = sql.indexOf('INSERT INTO installed_plugins')
  const updatePlacementsIdx = sql.indexOf('UPDATE plugin_placements')
  const updateKvIdx = sql.indexOf('UPDATE plugin_kv_store')
  const updateCollectionsIdx = sql.indexOf('UPDATE plugin_collections')
  const updateBlobsIdx = sql.indexOf('UPDATE plugin_blobs')
  const updateProvenanceIdx = sql.indexOf('UPDATE plugin_provenance')
  const deleteParentIdx = sql.indexOf("DELETE FROM installed_plugins WHERE plugin_id = 'community.orca-git'")

  assert.ok(insertParentIdx > 0, 'must insert new installed_plugins parent row')
  assert.ok(updatePlacementsIdx > insertParentIdx, 'plugin_placements update must follow parent insert')
  assert.ok(updateKvIdx > insertParentIdx, 'plugin_kv_store update must follow parent insert')
  assert.ok(updateCollectionsIdx > insertParentIdx, 'plugin_collections update must follow parent insert')
  assert.ok(updateBlobsIdx > insertParentIdx, 'plugin_blobs update must follow parent insert')
  assert.ok(updateProvenanceIdx > insertParentIdx, 'plugin_provenance update must follow parent insert')
  assert.ok(deleteParentIdx > updateProvenanceIdx, 'legacy parent delete must happen after all FK child updates')

  // Must include idempotency, slug collision protection & outbox/epoch cleanup guards
  assert.match(sql, /orcagit__mig_/)
  assert.match(sql, /ON CONFLICT \(plugin_id\) DO NOTHING/)
  assert.match(sql, /AND NOT EXISTS/)
  assert.match(sql, /UPDATE bots\s+SET template_id = 'community\.git-worktree:reviewer'/)
  assert.match(sql, /SET pending_tool_approvals_json =/)
  assert.match(sql, /SET user_tool_overrides =/)
  assert.match(sql, /UPDATE agent_tool_policies/)
  assert.match(sql, /UPDATE plugin_registry_sources/)
  assert.match(sql, /"community\.orca-git:reviewer"/)
  assert.match(sql, /UPDATE project_bot_bindings/)
  assert.match(sql, /UPDATE workspace_allocations/)
  assert.match(sql, /UPDATE plugin_event_cursors/)
  assert.match(sql, /UPDATE session_tool_epochs\s+SET active = FALSE/)
  assert.match(sql, /%orcagit_%/)
})

test('computeInstallImpactPreview classifies steward_bots-only tools into botOnlyToolCount and excludes empty-scope tools from userSessionToolCount', () => {
  const registry = makeStubRegistryService()
  const base = loadGitWorktreeManifest()
  const synthetic = {
    ...base,
    contributes: {
      ...base.contributes,
      tools: [
        ...base.contributes!.tools!,
        {
          name: 'steward_audit',
          description: 'Read-only steward audit helper.',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          tier: 'read' as const,
          recommendedTargets: { scopes: ['steward_bots' as const] },
        },
      ],
    },
  }
  const preview = registry.computeInstallImpactPreview(synthetic, {
    trustTier: 'community_local',
    origin: 'featured',
    reviewed: true,
  })
  assert.equal(preview.toolBudget.userSessionToolCount, 1)
  assert.equal(preview.toolBudget.botOnlyToolCount, 4)
})

test('PluginManager.refreshInstalledManifest updates stale featured manifest in place, preserves enabled/config, and retires stale tool epochs', async () => {
  const rows = new Map<string, Record<string, unknown>>()
  let retiredEpochsForPlugin = 0

  const db = {
    async query(sql: string, params: readonly unknown[] = []) {
      const q = sql.replace(/\s+/g, ' ').trim()
      if (q.startsWith('INSERT INTO installed_plugins')) {
        const [plugin_id, slug, version, trust_tier, runtime_kind, enabled, ts, configStr, manifestStr] = params as [
          string, string, string, string, string, boolean, number, string, string,
        ]
        const row: Record<string, unknown> = {
          plugin_id,
          slug,
          version,
          trust_tier,
          runtime_kind,
          enabled,
          installed_at: ts,
          updated_at: ts,
          config_json: JSON.parse(configStr),
          data_state: 'active',
          manifest_json: JSON.parse(manifestStr),
        }
        rows.set(plugin_id, row)
        return { rows: [row], rowCount: 1 }
      }
      if (q.startsWith('UPDATE installed_plugins SET slug = $2')) {
        const [plugin_id, slug, version, runtime_kind, manifestStr, ts] = params as [
          string, string, string, string, string, number,
        ]
        const prev = rows.get(plugin_id)
        if (!prev) return { rows: [], rowCount: 0 }
        const next = {
          ...prev,
          slug,
          version,
          runtime_kind,
          manifest_json: JSON.parse(manifestStr),
          updated_at: ts,
        }
        rows.set(plugin_id, next)
        return { rows: [next], rowCount: 1 }
      }
      if (q.startsWith('UPDATE session_tool_epochs SET active = FALSE')) {
        if (String(params[0] ?? '').includes(GIT_WORKTREE_PLUGIN_ID)) retiredEpochsForPlugin++
        return { rows: [], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    },
  } as unknown as Db

  const manager = new PluginManager({ db, hostVersion: '0.2.0' })
  const latestManifest = loadGitWorktreeManifest()
  const staleManifest = {
    ...latestManifest,
    contributes: {
      ...latestManifest.contributes,
      tools: [
        ...latestManifest.contributes!.tools!,
        {
          name: 'list_branches',
          description: 'Legacy redundant list_branches wrapper.',
          inputSchema: { type: 'object' as const, properties: {}, additionalProperties: false },
          tier: 'read' as const,
          recommendedTargets: { scopes: ['workspace_sessions' as const] },
        },
      ],
    },
  }

  await manager.installPlugin({
    manifest: staleManifest,
    trustTier: 'community_local',
    enabled: false,
    config: { baseBranch: 'develop' },
  })
  assert.equal(manager.getPlugin(GIT_WORKTREE_PLUGIN_ID)?.manifest.contributes?.tools?.length, 5)

  const refreshed = await manager.refreshInstalledManifest(GIT_WORKTREE_PLUGIN_ID, latestManifest)
  assert.ok(refreshed)
  assert.equal(refreshed.enabled, false, 'user disabled state must be preserved')
  assert.deepEqual(refreshed.config, { baseBranch: 'develop' }, 'user config must be preserved')
  assert.equal(refreshed.manifest.contributes?.tools?.length, 4, 'manifest must be refreshed to slimmed 4-tool surface')
  assert.equal(retiredEpochsForPlugin, 1, 'stale tool epochs must be deactivated when tool surface shrinks')
})
