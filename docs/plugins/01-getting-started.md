# 01 — Getting Started with AnywhereAI Plugins (`v0.2.0`)

Welcome to the **AnywhereAI AI-Native Plugin Platform (`pluginApiVersion: "1.0"`)**.
In 15 minutes you can scaffold, unit-test, hot-reload, package, and sign a plugin targeting `@anywhereai/plugin-sdk@^1.0.0`.

## Prerequisites

- **Node.js `>= 24.9`** (ships built-in `node:sqlite` and `node:test`, zero native compilation)
- An AnywhereAI `v0.2.0+` Core Hub (local or remote)

## 1. Scaffold a New Plugin

Use `@anywhereai/create-plugin` or `@anywhereai/plugin-cli init` to create a working project from the official starter template (`packages/plugin-template/`):

```bash
# Using the flag-based scaffold CLI
npx @anywhereai/create-plugin my-notes \
  --id community.my-notes \
  --slug mynotes \
  --template sdui-only

# Or via plugin-cli directly
npx @anywhereai/plugin-cli init ./my-notes \
  --id community.my-notes \
  --slug mynotes \
  --template bot-and-tools
```

Supported starter templates:
- `sdui-only`: Closed 16-primitive `sdui/1` Inspector tab, KV storage, read/write tools, and symmetric migration.
- `bot-and-tools`: Adds a custom `BotTemplateContribution` with kernel-enforced security floors and `static_system` prompt instructions.
- `webview-companion`: Adds a `workspaceViewers` 1:1 split-screen companion (`sandboxed-webview` + `sdui/1` mobile fallback), `web-dist/companion.html`, and custom `linkSchemes`.
- `workspace-devops`: Adds `device_workspace` state scope, `draftSessionOptions`, and declared `device:verbs` permissions for workspace automation.

Generated project layout:

```text
my-notes/
├── .github/workflows/release-plugin.yml  # SHA-pinned build, validate, pack, Attestation & Release workflow
├── manifest.json                         # Validated plugin manifest (pluginApiVersion: "1.0")
├── package.json                          # Depends on @anywhereai/plugin-sdk@^1.0.0, plugin-cli & plugin-test-kit
├── tsconfig.json                         # TypeScript ES2023/NodeNext build config (outDir: dist)
├── README.md                             # Quickstart instructions
├── src/
│   └── index.ts                          # Single-entry definePlugin(...) + runStdioSidecar(...) entrypoint
└── test/
    └── plugin.test.ts                    # Fast (~5ms) unit tests using createMockPluginHost()
```

## 2. Run Static Validation & Fast Unit Tests

```bash
cd my-notes
npm test

# Validate manifest, Spike S1 64-char wire tool names, permissions, SDUI/v1 trees & safe asset paths
npx @anywhereai/plugin-cli validate .
```

## 3. Hot-Reload in a Local AnywhereAI Core Hub (`AA_PLUGIN_DEV_DIRS`)

Point your local Hub's `AA_PLUGIN_DEV_DIRS` environment variable at your plugin directory (or parent workspace directory):

```bash
# Inspect your plugin and generate the ready-to-paste AA_PLUGIN_DEV_DIRS export
npx @anywhereai/plugin-cli dev .

# Start or reload Core with AA_PLUGIN_DEV_DIRS configured
AA_PLUGIN_DEV_DIRS="/abs/path/to/my-notes" npm run dev -w @anywhereai/core
```

While iterating, trigger an authenticated reload without restarting Core either via **Settings → Plugin Marketplace → Developer & Sources → Reload Dev Plugins** or via `POST /api/v1/plugins/dev/reload`:

```bash
npx @anywhereai/plugin-cli dev . \
  --hub http://127.0.0.1:8787 \
  --token "$AA_ADMIN_TOKEN" \
  --reload
```

> **Security note**: `AA_PLUGIN_DEV_DIRS` enforces server-side root whitelisting (`assertDevDirsWithinAllowedRoots`), always installs plugins as `trustTier: "community_local"`, never lets local plugins spoof `anywhere.*` or `distribution.builtin: true`, and never bypasses explicit local-execution confirmation for `device-pinned` / `device-workspace` sidecars.

## 4. Pack a Deterministic `.aaplug` Archive

```bash
npx @anywhereai/plugin-cli pack . --out dist/mynotes-1.0.0.aaplug
```

This creates a bit-for-bit reproducible `.tar.gz` archive (`.aaplug`) with zero symlinks, normalized paths, and outputs both `archiveSha256` and `manifestSha256`. You can install it immediately from **Settings → Plugin Marketplace → Developer & Sources → Install Local .aaplug Package** to inspect the AI-Native Pre-Install Impact Preview card.

## Next Steps

- [02 — Manifest & SDK Reference](./02-manifest-and-sdk.md)
- [03 — Capabilities, Tools, Prompt Slots & Context Snapshots](./03-capabilities-tools-and-prompts.md)
- [04 — UI: Closed 16-Primitive SDUI v1 & Sandboxed Webview](./04-ui-sdui-and-webview.md)
- [05 — Security, Out-of-Process Sidecars & Symmetric Migration](./05-security-sidecar-and-migration.md)
- [06 — Testing, Packaging, Signing & Publishing to the Registry](./06-testing-packaging-and-publishing.md)
