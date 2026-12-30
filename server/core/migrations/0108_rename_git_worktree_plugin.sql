-- Phase 5.1 (0.2.0) Neutral rename of legacy `community.orca-git` (`orcagit`) -> `community.git-worktree` (`gitwt`).
-- Numbering discipline: 0093-0099 reserved for v0.1.x hotfixes; 0.2.0 starts at 0100.
-- Fully idempotent: safe on fresh databases, databases with only legacy rows, or databases with both IDs.

DO $$
DECLARE
  has_legacy BOOLEAN;
  has_target BOOLEAN;
  legacy_slug TEXT;
  target_slug TEXT;
BEGIN
  SELECT EXISTS (SELECT 1 FROM installed_plugins WHERE plugin_id = 'community.orca-git') INTO has_legacy;
  SELECT EXISTS (SELECT 1 FROM installed_plugins WHERE plugin_id = 'community.git-worktree') INTO has_target;

  -- 1. Migrate parent row in `installed_plugins` first (child tables use FK `ON DELETE CASCADE` without `ON UPDATE CASCADE`).
  IF has_legacy AND NOT has_target THEN
    SELECT slug INTO legacy_slug FROM installed_plugins WHERE plugin_id = 'community.orca-git';
    IF EXISTS (SELECT 1 FROM installed_plugins WHERE slug = 'gitwt' AND plugin_id <> 'community.orca-git') THEN
      -- Free legacy row's slug before inserting target row so `UNIQUE(slug)` never trips `23505`.
      UPDATE installed_plugins
         SET slug = 'orcagit__mig_' || substr(md5(plugin_id), 1, 8)
       WHERE plugin_id = 'community.orca-git';
      target_slug := legacy_slug;
    ELSE
      target_slug := 'gitwt';
    END IF;

    INSERT INTO installed_plugins (
      plugin_id, slug, version, trust_tier, runtime_kind, enabled,
      installed_at, updated_at, config_json, data_state, manifest_json
    )
    SELECT
      'community.git-worktree',
      target_slug,
      version,
      trust_tier,
      runtime_kind,
      enabled,
      installed_at,
      updated_at,
      config_json,
      data_state,
      CASE
        WHEN jsonb_typeof(manifest_json) = 'object' THEN
          jsonb_set(
            jsonb_set(manifest_json, '{id}', '"community.git-worktree"'::jsonb, TRUE),
            '{slug}', to_jsonb(target_slug), TRUE
          )
        ELSE manifest_json
      END
    FROM installed_plugins
    WHERE plugin_id = 'community.orca-git'
    ON CONFLICT (plugin_id) DO NOTHING;

    has_target := TRUE;
  END IF;

  -- 2. Migrate FK-constrained child tables before deleting legacy parent row.
  IF has_legacy AND has_target THEN
    UPDATE plugin_placements
       SET plugin_id = 'community.git-worktree'
     WHERE plugin_id = 'community.orca-git'
       AND NOT EXISTS (SELECT 1 FROM plugin_placements WHERE plugin_id = 'community.git-worktree');

    UPDATE plugin_kv_store AS src
       SET plugin_id = 'community.git-worktree'
     WHERE src.plugin_id = 'community.orca-git'
       AND NOT EXISTS (
         SELECT 1 FROM plugin_kv_store AS dst
          WHERE dst.plugin_id = 'community.git-worktree' AND dst.key = src.key
       );

    UPDATE plugin_collections AS src
       SET plugin_id = 'community.git-worktree'
     WHERE src.plugin_id = 'community.orca-git'
       AND NOT EXISTS (
         SELECT 1 FROM plugin_collections AS dst
          WHERE dst.plugin_id = 'community.git-worktree'
            AND dst.collection = src.collection
            AND dst.doc_id = src.doc_id
       );

    UPDATE plugin_blobs AS src
       SET plugin_id = 'community.git-worktree'
     WHERE src.plugin_id = 'community.orca-git'
       AND NOT EXISTS (
         SELECT 1 FROM plugin_blobs AS dst
          WHERE dst.plugin_id = 'community.git-worktree' AND dst.blob_id = src.blob_id
       );

    UPDATE plugin_provenance
       SET plugin_id = 'community.git-worktree'
     WHERE plugin_id = 'community.orca-git'
       AND NOT EXISTS (SELECT 1 FROM plugin_provenance WHERE plugin_id = 'community.git-worktree');

    DELETE FROM installed_plugins WHERE plugin_id = 'community.orca-git';
  END IF;
END $$;

-- Normalize any remaining nested `community.orca-git` references inside `installed_plugins.manifest_json`
-- (e.g. `recommendedTargets.botTemplates`, `quickSettings[*].targetSection` on non-featured/sideloaded installs).
UPDATE installed_plugins
   SET manifest_json = replace(
         replace(
           replace(manifest_json::text, '"community.orca-git:reviewer"', '"community.git-worktree:reviewer"'),
           '"plugin:community.orca-git"', '"plugin:community.git-worktree"'
         ),
         '"community.orca-git"', '"community.git-worktree"'
       )::jsonb
 WHERE plugin_id = 'community.git-worktree'
   AND jsonb_typeof(manifest_json) = 'object'
   AND manifest_json::text LIKE '%community.orca-git%';

-- 3. Non-FK plugin tables referencing plugin_id.
UPDATE plugin_context_snapshots AS src
   SET plugin_id = 'community.git-worktree'
 WHERE src.plugin_id = 'community.orca-git'
   AND NOT EXISTS (
     SELECT 1 FROM plugin_context_snapshots AS dst
      WHERE dst.plugin_id = 'community.git-worktree'
        AND dst.provider_id = src.provider_id
        AND dst.scope_key = src.scope_key
   );
DELETE FROM plugin_context_snapshots WHERE plugin_id = 'community.orca-git';

UPDATE session_plugin_overrides AS src
   SET plugin_id = 'community.git-worktree'
 WHERE src.plugin_id = 'community.orca-git'
   AND NOT EXISTS (
     SELECT 1 FROM session_plugin_overrides AS dst
      WHERE dst.session_id = src.session_id AND dst.plugin_id = 'community.git-worktree'
   );
DELETE FROM session_plugin_overrides WHERE plugin_id = 'community.orca-git';

UPDATE workspace_allocations
   SET plugin_id = 'community.git-worktree'
 WHERE plugin_id = 'community.orca-git';

UPDATE plugin_revocation_state AS src
   SET plugin_id = 'community.git-worktree'
 WHERE src.plugin_id = 'community.orca-git'
   AND NOT EXISTS (
     SELECT 1 FROM plugin_revocation_state AS dst
      WHERE dst.plugin_id = 'community.git-worktree' AND dst.source_id = src.source_id
   );
DELETE FROM plugin_revocation_state WHERE plugin_id = 'community.orca-git';

-- Invalidate stale cached marketplace indexes still listing legacy `community.orca-git` so Discover never shows duplicate cards.
UPDATE plugin_registry_sources
   SET last_index_json = NULL,
       last_index_serial = 0
 WHERE last_index_json IS NOT NULL
   AND last_index_json::text LIKE '%community.orca-git%';

-- 4. Bot template bindings, pending upgrade approvals, user tool overrides & agent tool policies
--    (`community.orca-git:reviewer` -> `community.git-worktree:reviewer`, `orcagit_*` -> `gitwt_*`).
UPDATE bots
   SET template_id = 'community.git-worktree:reviewer'
 WHERE template_id = 'community.orca-git:reviewer';

UPDATE bots AS b
   SET pending_tool_approvals_json = COALESCE((
         SELECT jsonb_agg(
           CASE
             WHEN jsonb_typeof(elem) = 'object' THEN
               elem || jsonb_strip_nulls(jsonb_build_object(
                 'pluginId', CASE WHEN elem->>'pluginId' = 'community.orca-git' THEN 'community.git-worktree' ELSE NULL END,
                 'templateId', CASE WHEN elem->>'templateId' = 'community.orca-git:reviewer' THEN 'community.git-worktree:reviewer' ELSE NULL END,
                 'target', CASE
                   WHEN (elem->>'target') LIKE 'orcagit_%' THEN 'gitwt_' || substr(elem->>'target', 9)
                   WHEN (elem->>'target') LIKE 'mcp__aa__orcagit_%' THEN 'mcp__aa__gitwt_' || substr(elem->>'target', 18)
                   ELSE NULL
                 END
               ))
             ELSE elem
           END
         )
         FROM jsonb_array_elements(b.pending_tool_approvals_json) AS elem
       ), '[]'::jsonb)
 WHERE jsonb_typeof(b.pending_tool_approvals_json) = 'array'
   AND (
     b.pending_tool_approvals_json::text LIKE '%community.orca-git%'
     OR b.pending_tool_approvals_json::text LIKE '%orcagit_%'
   );

UPDATE bots AS b
   SET user_tool_overrides = COALESCE((
         SELECT jsonb_object_agg(norm.k, norm.v)
         FROM (
           SELECT DISTINCT ON (k) k, v
           FROM (
             SELECT
               CASE
                 WHEN e.key LIKE 'orcagit_%' THEN 'gitwt_' || substr(e.key, 9)
                 WHEN e.key LIKE 'mcp__aa__orcagit_%' THEN 'mcp__aa__gitwt_' || substr(e.key, 18)
                 ELSE e.key
               END AS k,
               e.value AS v,
               CASE WHEN e.key LIKE 'orcagit_%' OR e.key LIKE 'mcp__aa__orcagit_%' THEN 1 ELSE 0 END AS is_legacy
             FROM jsonb_each(b.user_tool_overrides) AS e
           ) AS mapped
           ORDER BY k, is_legacy ASC
         ) AS norm
       ), '{}'::jsonb)
 WHERE jsonb_typeof(b.user_tool_overrides) = 'object'
   AND b.user_tool_overrides::text LIKE '%orcagit_%';

UPDATE agent_tool_policies AS src
   SET tool = 'gitwt_' || substr(src.tool, 9)
 WHERE src.tool LIKE 'orcagit_%'
   AND NOT EXISTS (
     SELECT 1 FROM agent_tool_policies AS dst
      WHERE dst.agent_id = src.agent_id
        AND dst.tool = 'gitwt_' || substr(src.tool, 9)
   );
DELETE FROM agent_tool_policies WHERE tool LIKE 'orcagit_%';

UPDATE project_bot_bindings AS src
   SET template_id = 'community.git-worktree:reviewer'
 WHERE src.template_id = 'community.orca-git:reviewer'
   AND NOT EXISTS (
     SELECT 1 FROM project_bot_bindings AS dst
      WHERE dst.project_id = src.project_id
        AND dst.template_id = 'community.git-worktree:reviewer'
        AND dst.cardinality = 'per_project'
   );
DELETE FROM project_bot_bindings WHERE template_id = 'community.orca-git:reviewer';

-- 5. Migrate any outbox consumer cursors and retire active tool epochs referencing legacy `community.orca-git` / `orcagit_*`.
UPDATE plugin_event_cursors AS src
   SET consumer_id = replace(src.consumer_id, 'community.orca-git', 'community.git-worktree')
 WHERE src.consumer_id LIKE '%community.orca-git%'
   AND NOT EXISTS (
     SELECT 1 FROM plugin_event_cursors AS dst
      WHERE dst.consumer_id = replace(src.consumer_id, 'community.orca-git', 'community.git-worktree')
   );
DELETE FROM plugin_event_cursors WHERE consumer_id LIKE '%community.orca-git%';

UPDATE session_tool_epochs
   SET active = FALSE
 WHERE active = TRUE
   AND (
     direct_plugin_tools_json::text LIKE '%community.orca-git%'
     OR direct_plugin_tools_json::text LIKE '%orcagit_%'
     OR folded_readonly_tools_json::text LIKE '%community.orca-git%'
     OR folded_readonly_tools_json::text LIKE '%orcagit_%'
   );
