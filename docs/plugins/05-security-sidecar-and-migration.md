# 05 — Security, Out-of-Process Sidecars, Storage & Symmetric Migration

AnywhereAI's microkernel enforces defense-in-depth across process execution, filesystem storage, network egress, device verbs, and portable data migration.

## 1. Out-of-Process Sidecar Runtime & Placement (`plugin_placements`)

Third-party plugins NEVER execute inside the Core Node.js process (`worker_threads` and in-process `eval` are strictly prohibited). Instead, Core manages them via `SidecarHostManager`:

- **Transports**:
  - `stdio`: JSON-RPC over stdin/stdout with 4 MiB bounded frame reading (prevents OOM) and automatic environment scrubbing (strips case-insensitive `NODE_OPTIONS`, `LD_PRELOAD`, `DYLD_*`, `AA_*`, tokens/secrets, and pins sandboxed `XDG_*` directories).
  - `streamable-http` (`remote-http`): Protected by IP-pinned `createSsrfGuardedFetch` blocking RFC 6890 private/loopback/link-local/cloud-metadata IPs, IPv6 zone tricks, and embedded credentials.
- **State Scope (`stateScope`)** — prevents multi-device SQLite split-brain:
  - `'hub_singleton'`: Global single-writer state (e.g., paper library, personal ledger) anchored on `'server-unit'` or one `'device-pinned'` host.
  - `'device_workspace'`: Follows the workspace's owning DeviceNode (e.g., Git/Worktree automation). When the host device is offline, Core fails closed with `E_PLUGIN_HOST_OFFLINE`.
- **3-Strike Crash Circuit Breaker**: Repeated sidecar crashes transition the placement to `suspended` under transactional row locks until explicitly resumed via `POST /api/v1/plugins/:id/resume`.
- **Local Execution Consent**: Direct `PUT /api/v1/plugins/:id/placement` or sidecar `start()` for `community_local` plugins in `'device-pinned'` / `'device-workspace'` mode fails closed with `E_APPROVAL_REQUIRED` until an admin explicitly confirms local execution (`POST /api/v1/plugins/:id/confirm-local-exec` or `confirmLocalExec: true`). During Marketplace/dev-dir installation, unconfirmed placements safely stage in `'server-unit'` until confirmed.

## 2. Physically Isolated Plugin Storage

Third-party plugins never touch PostgreSQL directly and never create foreign keys against kernel tables. Use the three kernel-mediated storage APIs (each gated by manifest `permissions`):

| Permission | Storage Primitive | Physical Location / Isolation |
|---|---|---|
| `storage:kv` | `plugin_kv_store` & `plugin_collections` | Partitioned strictly by `plugin_id`; supports `sensitivity: 'public' \| 'private' \| 'sealed'`. |
| `storage:blobs` | Content-addressed binary blobs | `<AA_DATA_DIR>/plugins/blobs/<pluginId>/` with `lstatSync`/`realpathSync` anti-symlink checks and HTTP 206 Range + ETag support. |
| `storage:sqlite` | Per-plugin `node:sqlite` (`DatabaseSync`) | `<AA_DATA_DIR>/plugins/data/<pluginId>/db.sqlite` (zero PG `max_connections` overhead; `purge` atomically removes the file). |

### `keep_data` vs `purge` Uninstall Lifecycle

- `POST /api/v1/plugins/:id/uninstall` with `{ mode: "keep_data" }` disables the plugin, stops its sidecar, and preserves all KV/collections/blobs/SQLite files. Users inspect disk usage and restore or permanently delete it under **Settings → Plugin Marketplace → Archived Data**.
- `{ mode: "purge" }` deletes DB rows, snapshots, overrides, and `plugin_placements` inside a single PostgreSQL transaction, then removes disk files only after commit so rollbacks never lose data.

## 3. Six-Layer Hardened Git Device Verbs & Worktree Saga

Plugins with `{ kind: 'device:verbs', verbs: ['git.worktree', 'git.inspect', 'git.push', 'workspace.read_meta'] }` never get raw shell execution. Every Git verb passes six layers of defense on both local devices and SSH remotes (paired with the kernel-managed `workspace_allocations` Saga):
1. Minimum Git version gate (`git >= 2.45.1`, `E_GIT_TOO_OLD`).
2. Character-level Git INI lexer scanning `commonGitDir/config`, `gitDir/config`, and `gitDir/config.worktree` to block `core.fsmonitor`, `core.hooksPath`, `core.sshCommand`, `diff.external`, `filter.*`, `credential.*`, `include.*`, etc. (`E_GIT_UNSAFE_CONFIG`).
3. Command-line neutralization (`-c core.attributesFile=/dev/null`, `GIT_ATTR_NOSYSTEM=1`, `protocol.allow=never`, `protocol.https.allow=always`).
4. Explicit HTTPS URL SSRF + DNS check and ephemeral `0700` `GIT_ASKPASS` for `git.push` with secret scrubbing.
5. Symlink-proof `.git`/`commondir` validation and strict root confinement under `<AA_HOME>/worktrees/`.
6. Strict whitelisted typed Git verbs (zero arbitrary CLI argument passthrough), orchestrated by the kernel `workspace_allocations` Saga (`FOR UPDATE` locking, dirty-fork `git stash create`, and rollback cleanup).

## 4. Symmetric Portable Data Migration (`migration` Contract)

Every serious plugin should implement the symmetric migration contract so users can move between self-hosted servers and local hubs without data loss:

```json
"migration": {
  "schemaVersion": 1,
  "export": "migration.export",
  "import": "migration.import",
  "fullResyncMethod": "migration.fullResync"
}
```

Migration security guarantees enforced by `PluginMigrationService`:
- Authentication (`full` scope) and rate-limiting run in Fastify `preParsing` **before** buffering up to 16 MiB bodies.
- Every bundle is wrapped in format `aa-plugin-migration/1` with canonical SHA-256 checksum verified via `timingSafeEqual`.
- Deep prototype pollution (`__proto__`, `constructor`, `prototype`) and nesting depth `> 24` fail closed.
- `includeSensitive: false` (default) prevents leaking `private`/`sealed` items; importing sensitive bundles requires explicit `allowSensitive: true`.
- `fullResyncMethod` recovers Outbox event cursors if a plugin was disabled longer than the 7-day kernel Outbox retention window.

## 5. Sanitized `anywhere-profile.json`

Users can export/import their plugin setup and custom registries via **Settings → Plugin Marketplace → Developer & Sources → anywhere-profile.json**. Core recursively scrubs `settingsSchema` `secret: true`/`uiWidget: 'password'` fields, sensitive key patterns (`secret`, `token`, `password`/`pwd`, `apiKey`, `*Key`, `oauth`, `cookie`, `webhook`, `dsn`, `jdbc`, `connectionString`, `auth`, `pem`), and sensitive value patterns (PEM/PGP private keys, JWTs, `Bearer`/`Basic`/`Token` headers, platform `aaa_`/`aat_` tokens, GitHub/AWS/Slack/Discord/Feishu secrets, credentialed URIs like `postgres://user:pass@` or `https://token@`, and secret query params) before export and during import.
