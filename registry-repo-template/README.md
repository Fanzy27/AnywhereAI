# AnywhereAI Official Plugin Registry Blueprint (`Fanzy27/anywhereai-plugins`)

> **Zero-Server GitHub-Native Plugin Marketplace Registry** (`AnywhereAI v0.2.0` GA).
> Infrastructure cost: **$0 / month** — powered strictly by GitHub Repository + GitHub Actions + GitHub Pages + Ed25519 Merkle verification.

## Architecture Overview

1. **Physical Repository Isolation (`OPUS-M-P0-3`)**:
   - This registry repository is completely isolated from the main product repository (`Fanzy27/AnywhereAI`).
   - It never holds `AA_RELEASE_SIGN_KEY` or `AA_WEB_BUNDLE_SIGN_KEY`; it holds only the dedicated `AA_REGISTRY_SIGN_KEY` inside the protected GitHub Environment `registry-signing`.
2. **Signed Merkle Verification Chain (`OPUS-M-P0-2`)**:
   - Clients pin `PINNED_REGISTRY_KEYS` at build time.
   - Verification order (fail-closed on any mismatch):
     `Ed25519(index.json, index.json.sig)` → `detailSha256` + `detailSize` of raw `plugins/<id>.json` → `assetSha256` (+ optional `manifestSha256`) of `.aaplug`.
3. **Triple-Immutable GitHub Ownership Lock (`OPUS-M-P1-3`)**:
   - Every plugin declaration locks `githubRepoId` (numeric), `githubOwnerId` (numeric), and `maintainers[].githubUserId` (numeric) to defeat repository transfer and account takeover attacks.
4. **3-Stage Isolated CI + 2-Workflow Fork PR Review (`OPUS-M-P1-2`)**:
   - `registry-pr-check.yml` (`on: pull_request`, `permissions: {}`, zero secrets): runs read-only static validation, writes `$GITHUB_STEP_SUMMARY`, and uploads `pr-review-report` artifact.
   - `registry-pr-comment.yml` (`on: workflow_run`, `permissions: { pull-requests: write }`, **never checks out PR code**): reads PR number strictly from `github.event.workflow_run.pull_requests[0].number`, escapes HTML & neutralizes `@mentions`, and posts the review card.
   - `registry-publish.yml`: isolates `scan-untrusted` (`permissions: {}`) → `open-review-issues` (no signing key) → `sign-and-publish` (`environment: registry-signing`, builds deterministic `index.json`, signs `index.json.sig` & `revoked.json.sig`, deploys GitHub Pages).
5. **15-Minute ETag `revoked.json` Kill-Switch (`OPUS-M-P2-1`)**:
   - Guardrails forbid wildcard version ranges (`*`, `>=0.0.0`) for `disable` / `critical_malware` and forbid disabling `anywhere.*` built-in plugins (official plugins may only receive `advisory` notices).

## Required GitHub Repository Protection Settings

Before publishing to production, enable all of the following on `main`:

1. **Require a pull request before merging**
2. **Require review from Code Owners** (`.github/CODEOWNERS`)
3. **Require status checks to pass**: `registry-pr-check`
4. **Restrict who can push to matching branches** (disallow force-pushes)
5. **Create protected Environment `registry-signing`**:
   - Deployment branches: `main` only
   - Secret: `AA_REGISTRY_SIGN_KEY` (Ed25519 PKCS#8 PEM private key)
   - Variable: `AA_REGISTRY_KEY_ID` (e.g. `aa-reg-2026-v1`)

## Local Commands

```bash
# 1. Validate all plugin entries, revoked.json, and Merkle index hashes
node scripts/validate-registry.mjs

# 2. Deterministically rebuild index.json from plugins/*.json
node scripts/build-index.mjs --serial 2 --key-id aa-reg-2026-v1

# 3. Generate an Ed25519 test keypair, sign, and verify
node scripts/sign-registry.mjs keygen --out-dir /tmp/reg-keys
node scripts/sign-registry.mjs sign --file index.json --out index.json.sig --key /tmp/reg-keys/private.pem --key-id aa-reg-2026-v1
node scripts/sign-registry.mjs verify --file index.json --sig index.json.sig --pub /tmp/reg-keys/public.pem
```
