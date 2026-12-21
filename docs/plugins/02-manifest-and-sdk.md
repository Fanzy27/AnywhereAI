# 02 — Manifest & `@anywhereai/plugin-sdk` (`v1.0.0`) Reference

`@anywhereai/plugin-sdk` is formally frozen at **`1.0.0`** (`PLUGIN_SDK_VERSION = "1.0.0"`, `pluginApiVersion: "1.0"`). All third-party plugins targeting AnywhereAI `v0.2.0` GA must target `pluginApiVersion: "1.0"` and `"engines": { "anywhereai": ">=0.2.0" }`.

## Single-Entry `definePlugin()`

Every plugin defines its manifest, tools, HTTP/SDUI routes, capabilities, and symmetric migration handlers through `definePlugin()` from `@anywhereai/plugin-sdk`:

```ts
import {
  definePlugin,
  defineTool,
  definePrompt,
  defineMigration,
  defineStarterPrompt,
  isDirectMainModule,
  runStdioSidecar,
  sdui,
} from '@anywhereai/plugin-sdk'

export const myPlugin = definePlugin({
  manifest: {
    id: 'community.example',
    slug: 'example',
    version: '1.0.0',
    pluginApiVersion: '1.0',
    displayName: { zh: '示例插件', en: 'Example Plugin' },
    description: { zh: '展示冻结版 SDK v1.0.0 契约', en: 'Demonstrates frozen SDK v1.0.0 contracts' },
    author: { name: 'Your Name', url: 'https://github.com/you/anywhereai-plugin-example' },
    license: 'Apache-2.0',
    distribution: { builtin: false, category: 'productivity' },
    engines: {
      anywhereai: '>=0.2.0',
      protocolFeatures: ['plugins.v1'],
    },
    runtime: {
      core: {
        kind: 'out-of-proc-sidecar',
        stateScope: 'hub_singleton',
        defaultPlacement: 'server-unit',
        transport: 'stdio',
        command: 'node',
        args: ['./dist/index.js'],
        memoryLimitMb: 128,
      },
      web: { tier: 'sdui' },
    },
    permissions: ['storage:kv', 'routes:http', 'ai:inject:bots'],
    migration: defineMigration({
      schemaVersion: 1,
      export: 'migration.export',
      import: 'migration.import',
      fullResyncMethod: 'migration.fullResync',
    }),
    contributes: {
      tools: [
        defineTool({
          name: 'list_items',
          description: 'List saved items.',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          tier: 'read',
          recommendedTargets: { scopes: ['workspace_sessions', 'plugin_bots'] },
        }),
      ],
      prompts: [
        definePrompt({
          id: 'usage-hint',
          channel: 'static_system',
          priority: 120,
          tokenBudget: { maxTokens: 120, overflow: 'truncate' },
          recommendedTargets: { scopes: ['workspace_sessions'] },
          template: {
            zh: '可使用 {{tool:list_items}} 查看插件记录。',
            en: 'Call {{tool:list_items}} to inspect saved records.',
          },
        }),
      ],
      ui: {
        starterPrompts: [
          defineStarterPrompt({
            id: 'summarize',
            title: { zh: '整理记录', en: 'Summarize items' },
            subtitle: { zh: '汇总当前条目', en: 'Review active items' },
            promptText: { zh: '请用 list_items 总结我的条目', en: 'Summarize my items via list_items' },
          }),
        ],
      },
    },
  },
  tools: {
    async list_items(_args, ctx) {
      const items = (await ctx.storage.kv.get<unknown[]>('items')) ?? []
      return { ok: true, items }
    },
  },
})

// When executed directly by Core SidecarHostManager (`node ./dist/index.js`), speak stdio NDJSON JSON-RPC 2.0
// (`initialize`, `ping`, `tools/list`, `tools/call`, `http.handle`, `migration.export`, `migration.import`, `migration.fullResync`).
if (isDirectMainModule(import.meta.url)) {
  runStdioSidecar(myPlugin)
}
```

`definePlugin()` runs `validatePluginManifest()` immediately at load time and fails closed on any schema, security, or naming violation. Call `myPlugin.toManifestJson()` to emit canonical `manifest.json`.

## Naming & Namespace Rules

| Field | Pattern / Constraint | Reason |
|---|---|---|
| `id` | `/^[a-z0-9][a-z0-9._-]{2,80}$/` | Unique reverse-domain identifier. **`anywhere.*` is strictly reserved for official Tier 0 built-in plugins.** |
| `slug` | `/^[a-z0-9]{2,16}$/` | Short prefix for gateway tools (`mcp__aa__<slug>_<tool>`) and Desktop Webview origin (`aa-plugin://<slug>.<hubHash>.plugin.local`). |
| `tool.name` | `/^[a-z][a-z0-9_]{0,50}$/` | Combined wire name `mcp__aa__<slug>_<toolName>` **MUST be `<= 64` characters** (Spike S1 hard LLM API ceiling). |
| `distribution.builtin` | Must be `false` / omitted for third-party plugins | Kernel rejects any non-official plugin attempting to set `builtin: true` or `officialAlias`. |

## SemVer Engine Gating (`engines.anywhereai`)

AnywhereAI enforces `satisfiesHostEngine(hostVersion, range)` (see `server/core/src/kernel/plugins/semver.ts`):
- Stable hosts (e.g. `0.2.0`) reject prerelease-only plugins (`includePrerelease: false`).
- Prerelease hosts (e.g. `0.2.0-rc.1`) automatically enable `includePrerelease: true` so `>=0.2.0-0` ranges match during pre-release testing.
- GA plugins published to `Fanzy27/anywhereai-plugins` must declare `"engines": { "anywhereai": ">=0.2.0" }` and `"pluginApiVersion": "1.0"`.

## Declared Permissions

Plugins follow strict least privilege. Every kernel API checks the manifest's `permissions` array:

- Storage: `'storage:kv'`, `'storage:sqlite'`, `'storage:blobs'`
- Network & OAuth: `{ kind: 'network:outbound', domains: ['api.example.com'] }`, `{ kind: 'oauth:connector', providers: ['github'] }`
- Sessions & Workspaces: `'session:read'`, `'session:lifecycle'`, `'workspace:allocate'`
- Hardened Device Verbs: `{ kind: 'device:verbs', verbs: ['git.worktree', 'git.inspect', 'git.push', 'workspace.read_meta'] }`
- AI Injection & Bots: `'ai:inject:bots'`, `'ai:inject:user-sessions'`, `'bot:register'`
- Platform Surfaces: `'routes:http'`, `'scheduler:jobs'`, `'notifications:send'`, `'browser:capture_active_session'`
- Cross-Plugin Capabilities: `{ kind: 'capability:consume', capability: 'docs.vault' }`

## Exported SDK Surface (`@anywhereai/plugin-sdk`)

- Builders: `definePlugin`, `defineTool`, `definePrompt`, `defineBotTemplate`, `defineContextProvider`, `defineMigration`, `defineStarterPrompt`, `sdui` (`@anywhereai/plugin-sdk/sdui`)
- Validators: `validatePluginManifest`, `validateToolWireName`, `validateSduiViewSpec`, `validatePluginViewRef`, `validatePluginPermissions`, `validatePluginCapabilities`, `validatePluginMigrationContract`, `validatePluginContentPart`, `validatePluginContentParts`, `computeMigrationEnvelopeChecksum`
- Constants: `PLUGIN_SDK_VERSION`, `AA_GATEWAY_WIRE_PREFIX`, `MAX_WIRE_TOOL_NAME_LEN`, `ALLOWED_PLUGIN_API_VERSIONS`
