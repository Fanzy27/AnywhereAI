# 03 — Capabilities, AI-Native Tools, Prompt Slots & Context Snapshots

AnywhereAI is an **AI-Native** plugin platform: plugins do not merely add UI tabs—they register typed capabilities, inject tools across Claude Code / Codex / ACP / DSH sessions, contribute bounded prompt slots, and push O(1) context snapshots while respecting strict session privacy and taint boundaries.

## 1. Dual-Entry MCP Architecture & Frozen Tool Epochs

- **Official Tier 0 plugins** (`anywhere.docs`, `anywhere.daily`, `anywhere.inbox`, `anywhere.sources`, `anywhere.reports`) retain their original tool names on the existing `/api/v1/mcp` (`anywhere`) endpoint so user rules and `AGENTS.md` never break.
- **Third-party plugins** are served through the stateless HTTP MCP gateway `/api/v1/mcp/gateway` (server name `aa`). Every tool is exposed as `<slug>_<name>` and reaches LLM executors as `mcp__aa__<slug>_<name>` (`<= 64` chars).
- **Frozen Per-Session Tool Surface Epochs (`session_tool_epochs`)**:
  - Opening a session freezes its active tool surface to keep KV prompt prefix caches byte-stable and isolate plugin toggles from Bot circuit breakers.
  - Session tokens (`tok_sess_*`) are bound to `session_id` (not `epoch_id`), allowing explicit user reload from the Chat top bar **Plugin Injection Pill** (`POST /api/v1/sessions/:id/reload-tools`) without invalidating the token.
  - **Single-Session Budget**: `MAX_PLUGIN_TOOLS = 12` direct tools and `MAX_PLUGIN_SCHEMA_TOKENS = 3,500` schema tokens.
  - **`tier: 'act'` tools NEVER fold** into the meta-tool. Excess `read`/`none` tools automatically fold into the epoch-scoped read-only meta-tool `aa_plugin_tools` while remaining callable in the active epoch.

## 2. Prompt Slots & `{{tool:<name>}}` Rewriting

Core is the single source of truth for prompt compilation (`POST /api/v1/prompts/compile`, `server/core/src/kernel/prompt-compiler.ts`). It compiles 5 rigid priority layers:
1. `0: kernel_safety` — Kernel safety floor & non-negotiable security invariants
2. `100: bot_identity` — Bot base template & rules (expands official slots `{{work_tracking_rule}}`, `{{delivery_rule}}`, `{{memory_rule}}`)
3. `200: official_domain` — Enabled official Tier 0 domain `static_system` prompt contributions
4. `300: third_party_domain` — Enabled third-party plugin `static_system` prompt contributions (sorted by `priority`, bounded by `tokenBudget`, wrapped in escaped `<plugin_instructions>` fences)
5. `400: user_override` — User-provided session/bot override rules

Always reference your plugin's tools using **`{{tool:<name>}}`** placeholders in prompts and Bot templates:

```ts
template: {
  zh: '需要查询论文时调用 {{tool:search_papers}}。',
  en: 'Call {{tool:search_papers}} to search indexed papers.',
}
```

At compile time, the kernel automatically resolves `{{tool:search_papers}}` to the exact active wire name (`mcp__aa__lit_search_papers`)—or transparently rewrites it to an `aa_plugin_tools` call instruction if the tool was folded due to budget limits!

## 3. Push-First Context Snapshots & Kernel-Derived Taint

Prefer `mode: 'push_snapshot'` over `pull_on_turn`:
- Your plugin pushes compact, hash-deduplicated snapshots into `plugin_context_snapshots` (via `ctx.snapshots.push(providerId, scopeKey, contentText, opts?)`).
- `Hub.deliver()` performs an O(1) `<2ms` read with SHA-256 delta gating so identical snapshots are never re-injected across consecutive turns.
- **Taint Elevation**: The kernel automatically elevates taint to `'external_untrusted'` whenever a plugin holds `network:outbound` or `oauth:connector` permissions, regardless of what the manifest claims.
- **`taintPolicy` on `tier: 'act'` tools**:
  - `'strict_confirm'` (default): under `external_untrusted` taint, execution requires human confirmation.
  - `'safe_scoped_sink'`: permitted only for non-destructive scoped writes whose target is cryptographically/structurally locked by the kernel (`bound_worktree`, `bound_pr`, `session_scope`, or `project_scope`), such as posting a PR review comment on the triggering `(repo, prNumber)`.

## 4. Built-in Bot Templates & Kernel Security Floors

Plugins may declare `contributes.botTemplates` with `cardinality: 'singleton' | 'per_project' | 'multi'`.
- **Kernel-Derived Security Floors**: Any Bot template touching `network:outbound`, `oauth:connector`, `external_untrusted` context, or running as an unscoped headless worker is forcibly capped at `nativeToolPolicy = 'readonly_sandbox'` and `allowExternalMcpRelay = false`.
- **Old Device Node Fail-Closed (`bot.templates.v1`)**: If a target DeviceNode has not negotiated protocol feature `bot.templates.v1`, Core refuses to start restricted Bots with `E_DEVICE_UPGRADE_REQUIRED`.
- **Upgrade Governance (`merge3`)**: When a plugin updates a Bot template, user `append_rules` auto-update cleanly, `fork_override` runs 3-way merge (`merge3`), and any newly added `act` tool or outbound domain enters `pending_user_approval` until explicitly approved in Bot settings.

## 5. Cross-Plugin Capability Contracts

Plugins never import another plugin's database tables or internal modules. Instead, declare `capabilities.provides` and `capabilities.optional` / `capabilities.requires` using SemVer ranges:

```json
"capabilities": {
  "provides": [
    { "id": "literature.library", "version": "1.0.0", "methods": ["searchPapers", "readSection"] }
  ],
  "optional": [
    { "capability": "docs.vault", "versionRange": "^1.0.0" }
  ]
}
```

When calling `ctx.capabilities.invoke('docs.vault', 'commit', payload)`:
- The kernel strips any forged `_verifiedContext` or prototype keys (`__proto__`, `constructor`, `prototype`) recursively and stamps an immutable `callerActor: 'plugin:<yourId>'`.
- Always treat optional capabilities gracefully (hide export buttons or fall back to your own isolated storage when `anywhere.docs` or `anywhere.daily` is uninstalled).

## 6. Sensitive Session Hard Gate

When `session.privacy === 'sensitive'`:
- All non-official plugins receive **zero** injected tools, **zero** prompts, **zero** context snapshots, **zero** API/Blob/Webview access, and **zero** plaintext audit records.
- Your plugin does not need to implement this check manually—the microkernel enforces it fail-closed across MCP Gateway, Prompt Compiler, `Hub.deliver()`, and `/api/v1/plugins/:id/*`.
