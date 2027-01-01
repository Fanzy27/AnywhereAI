# 06 — Testing, Packaging, Signing & Publishing to the Registry

This guide walks through the end-to-end release pipeline from fast in-memory tests to publishing a signed, immutable release on the zero-server **`Fanzy27/anywhereai-plugins`** registry.

## 1. Fast In-Memory Unit Tests (`@anywhereai/plugin-test-kit`)

Use `createMockPluginHost()` to test your entire plugin in ~5ms without PostgreSQL or a running Hub:

```ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { createMockPluginHost } from '@anywhereai/plugin-test-kit'
import { myPlugin } from '../src/index.ts'

test('end-to-end tool, privacy, migration, and purge lifecycle', async () => {
  const host = createMockPluginHost()
  await host.register(myPlugin)

  // Normal tool call succeeds
  const res = await host.callTool(myPlugin.manifest.id, 'list_items', {})
  assert.equal(res.ok, true)

  // Sensitive session automatically blocks non-official plugins
  await assert.rejects(
    () => host.callTool(myPlugin.manifest.id, 'list_items', {}, { sessionPrivacy: 'sensitive' }),
    /E_FORBIDDEN|sensitive/i,
  )

  // Symmetric migration round-trip
  const bundle = await host.exportMigration(myPlugin.manifest.id)
  const imported = await host.importMigration(myPlugin.manifest.id, bundle, { mode: 'merge' })
  assert.equal(imported.ok, true)

  // Keep-data vs purge lifecycle
  await host.uninstall(myPlugin.manifest.id, { mode: 'purge' })
  assert.equal(host.isEnabled(myPlugin.manifest.id), false)
})
```

## 2. Static Validation & Deterministic `.aaplug` Packaging (`@anywhereai/plugin-cli`)

Run the exact same validation checks enforced by Core and the Registry CI before tagging a release:

```bash
# 1. Validate manifest.json, permissions, 64-char wire names, SDUI/v1 trees, and safe relative paths
npx @anywhereai/plugin-cli validate .

# 2. Deterministically pack a reproducible .aaplug (.tar.gz) archive + compute SHA-256 digests
npx @anywhereai/plugin-cli pack . --out dist/myplugin-1.0.0.aaplug --json
```

`pack` automatically:
- Rejects symlinks, `.git/`, path traversal, and missing top-level `manifest.json`.
- Sorts entries deterministically, zeroes tar/gzip mtime & uid/gid for bit-exact SHA-256 reproducibility across macOS/Linux/Windows.
- Writes `SHA256SUMS.txt` when `--sums` is specified.

## 3. Ed25519 Signing & Verification (`@anywhereai/plugin-cli sign`)

For private/team registries (or testing the Merkle verification flow locally), generate an Ed25519 keypair, sign artifacts, and verify envelopes:

```bash
# Generate Ed25519 keypair (private.pem mode 0600, public.pem SPKI PEM)
npx @anywhereai/plugin-cli sign keygen --out-dir ./keys

# Sign any file (index.json, revoked.json, or .aaplug) -> produces { keyId, alg: "ed25519", signature, payloadSha256 }
npx @anywhereai/plugin-cli sign create \
  --file index.json \
  --out index.json.sig \
  --key ./keys/private.pem \
  --key-id team-2026-v1

# Verify signature envelope
npx @anywhereai/plugin-cli sign verify \
  --file index.json \
  --sig index.json.sig \
  --pub ./keys/public.pem
```

## 4. Publishing a GitHub Immutable Release with Attestation

In your plugin repository (`owner/anywhereai-plugin-<name>`):

1. Enable **GitHub Immutable Releases** in repository settings so published tags and `.aaplug` assets can never be overwritten after release.
2. Add a release workflow (`.github/workflows/release-plugin.yml`, with all third-party Actions pinned to 40-char Commit SHAs) that:
   - Runs `npm test` and `npx @anywhereai/plugin-cli validate .`
   - Runs `npx @anywhereai/plugin-cli pack . --out dist/<slug>-<version>.aaplug --sums dist/SHA256SUMS.txt`
   - Generates provenance attestation via `actions/attest-build-provenance`
   - Publishes `<slug>-<version>.aaplug`, `manifest.json`, and `SHA256SUMS.txt` to the GitHub Release.

## 5. Submitting to `Fanzy27/anywhereai-plugins`

Fork `Fanzy27/anywhereai-plugins` (see `registry-repo-template/` in this repository for the exact schema and CI workflows) and open a PR adding **one declarative JSON file** `plugins/<your.plugin.id>.json`:

- Include your **triple-immutable GitHub identity**:
  - `githubRepoId` (numeric ID from `gh api repos/<owner>/<repo> --jq .id`)
  - `githubOwnerId` (numeric ID from `gh api users/<owner> --jq .id`)
  - `maintainers[].githubUserId` (numeric user IDs of authorized release publishers)
- Include `pluginApiVersion: "1.0"`, `"engines": { "anywhereai": ">=0.2.0" }`, HTTPS `assetUrl`, and exact 64-hex `assetSha256` & `manifestSha256`.
- Understand the **capability gate**:
  - `high_risk_human_gate` (any `act` tool, `network:outbound`, `oauth:connector`, `device:verbs`, `workspace:allocate`, `browser:capture_active_session`, `device_workspace` sidecar, `ai:inject:user-sessions`, or `sandboxed-webview`): every release requires maintainer review before indexing.
  - `low_risk_auto_index` (pure `sdui/1`, read-only, zero outbound network/OAuth/device verbs): eligible for delayed automated indexing when Immutable Releases and pinned-workflow Attestation pass.

Once merged into `main`, Stage 2b (`environment: registry-signing`) rebuilds the Merkle `index.json`, signs `index.json.sig` with `AA_REGISTRY_SIGN_KEY`, and publishes it to `https://registry.anywhereai.dev/v1/` at **$0 server cost**.
