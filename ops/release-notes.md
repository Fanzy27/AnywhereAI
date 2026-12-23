## AnywhereAI v0.2.0-dev.2 (Pre-release)

> **Pre-release Preview / 预发布预览版**: This build is marked as a GitHub Pre-release (`make_latest=false`) and will **not** be pushed to `v0.1.x` stable installations via automatic updates.

Personal, self-hosted AI chief of staff for work and life — across macOS, Windows, Linux, Android, iOS, and 24/7 Linux servers.

---

### What's New in v0.2.0-dev.2 / 本次更新

- **Session File Artifacts Interaction, Right-Click Context Menus & `+` New Tab Artifacts List**:
  - Left-clicking any file artifact across Assistant replies (Markdown links, `<file://...>`, inline-code file mentions), tool rows/details, turn diff rollups, inline & inbox acceptance cards, `Files`, `Changes`, and the workspace launcher opens the preview directly; right-clicking opens a unified context menu with **Copy absolute path** first, Open, Open in new tab, and OS-adaptive **Reveal in Finder / Show in File Explorer / Show in File Manager** (strictly fail-closed across remote devices, unpaired live Hubs, SSH relays, UNC/device-namespace paths, and sensitive paths).
  - Right-sidebar workspace tabs and the file preview header (`⋯`) support context menus (Copy absolute/workspace path, Reveal in OS file manager, Open in new tab, Close, Close other tabs).
  - Opening a `+` New Tab in the right sidebar now displays a complete **Session Output Artifacts** list by default (aggregating delivered, created, modified, and cited files with type, source badge, diff stats, size, turn, and timestamp while filtering plain `Read` noise), keeping Recent Open Files below.
- **Crisp Default Session Titles Without Touching Manual Renames**:
  - Distills overly long default session titles end-to-end across `@anywhereai/protocol`, Core, DeviceNode, DSH projector, and Web (with bounded multi-MB noise scanning): strips `[Anywhere Pre-Turn Context]` envelopes, system/IDE XML tags, Markdown syntax, and fenced code blocks; compacts long URLs and deep file paths; truncates cleanly by CJK-aware display width and English word boundaries; provides clean fallbacks for image-only/attachment-only prompts; prevents raw `firstUser` disk scrapes from blocking LLM title refinement; and preserves user manual renames (`titleSource = 'user'`) and historical titles verbatim.
- **Eliminated False "Capability Unsupported" Errors When Creating or Running Bots**:
  - Resolved root causes across Desktop, DeviceNode, Core, and Web: fixed `codex-acp` / `claude-acp` and custom profile engine classification and canonical ACP `dialect` declarations; accurately labeled SSH relays, rebound-Chief pseudo-DSH, standby `awaitingModel` DSH, and `mcpServers: false` entries in the Bot creation picker; stripped `<deviceId>:` prefixes, tolerated omitted `mcpServers` on audited isolated engines, added on-demand `node.agent.recheck` for stale `needs_login`, used `persistedCapabilities` on `GET /capabilities`, and filtered disabled `0.2.0` official plugin tools + isolated `expectedKernelTools` circuit breakers; hardened Desktop `claude auth status --json` & local credential fast-paths; added Codex cold-start MCP polling, Claude SDK 12s deadline & unenumerated `tools[]` probe population, and MCP prefix alias normalization; and surfaced specific bilingual remediation messages per `rejectedReasons`.
- **Accurate Device `lastSeenAt` & Online Device Card Display (#45)**:
  - Exposed durable `device_presence.last_seen_at` and offline `offline_since` from `GET /api/v1/devices`, prioritized `lastSeenAt` in `mapDevice`, hid contradictory "Last seen: N days ago" labels on online Console device cards, and relabeled online activity timestamps in Settings to "Last active" / "上次使用".
- **Restored Active Project Keeper Discovery After Desktop Cold Restart (#48)**:
  - Restored `role: 'AnywhereAI Bot'` (preserving human-readable duty in `brief`) strictly on outbound `runtime-state` and `ready` snapshots for exact-ID registry-confirmed active project keepers (`kind === 'project'`, `status === 'active'`, non-empty `projectId`), eliminating false `409 dsh_bot_binding_unavailable` errors when switching project keepers back from ACP/Antigravity to built-in DSH after a cold restart while keeping persisted DS-Bot files and #46 ownership checks intact.

### 0.2.0 Architecture & Flagship Workbenches (Carried from `v0.2.0-dev.1`)

- **Microkernel & AI-Native Plugin Architecture (`0.2.0` Phase 0–5)**:
  - Stateless dual-entry MCP (`anywhere` + `/api/v1/mcp/gateway` `aa`) with frozen per-session tool epochs, 5-layer slotted Prompt Compiler, `sensitive` session hard isolation, out-of-process Sidecar host isolation, 16-primitive SDUI v1, and sandboxed `aa-plugin://` companion views.
  - Built-in official plugins (`anywhere.reports`, `anywhere.sources`, `anywhere.inbox`, `anywhere.daily`, `anywhere.docs`) with symmetric data export/import migration and adaptive UI folding.
  - Serverless GitHub-Native Plugin Marketplace (`#/settings/plugins`, A+C Store workbench, curated bundles, pre-install AI-native impact preview, `.aaplug` packaging & sideloading, Ed25519 + Merkle verification, 15-min ETag kill-switch, `@anywhereai/plugin-sdk@1.0.0`, `@anywhereai/create-plugin`, `@anywhereai/plugin-cli`).
- **Flagship Workbenches, Reliability & Analytics**:
  - **Git & Worktree Workbench (`community.orca-git`)**, **Literature Workbench (`community.literature` v2.0.0)**, **Settings v2 & QuickSettings**, **Up/Down Composer History**, **Bot Keeper Resilience**, **Complete Token Usage Ledger (`0107`)**, and **Cross-Adapter Image Normalization**.

---

### Downloads / 安装包下载

| Platform | File | Notes |
|---|---|---|
| **macOS (Apple Silicon / M1–M4)** | `AnywhereAI-mac-arm64.dmg` | Signed & Apple notarized; includes embedded local server |
| **macOS (Intel)** | `AnywhereAI-mac-x64.dmg` | Signed & Apple notarized; includes embedded local server |
| **Windows (x64)** | `AnywhereAI-win-x64.exe` | NSIS installer; includes embedded local server |
| **Linux Desktop (x64)** | `AnywhereAI-linux-x64.AppImage` / `.deb` | Includes embedded local server |
| **Android** | `AnywhereAI-android.apk` | Pre-release internal APK; pairs via QR code or connection code |
| **iOS** | **TestFlight** (or Safari PWA) | Internal TestFlight beta only (never App Store production) |
| **Linux 24/7 Server (x64 / arm64)** | `anywhereai-server-linux-{x64,arm64}.tar.gz` | Prebuilt self-contained bundle (Core + Web + 24/7 Chief + embedded PostgreSQL) |

---

### Manual Pre-release Testing / 预发布版手动安装提示

> Stable `releases/latest` remains on `v0.1.10`. To test `v0.2.0-dev.2` on a staging server, download artifacts explicitly from the `v0.2.0-dev.2` release tag instead of `/releases/latest`.

SHA-256 checksums for all artifacts are published in `SHA256SUMS.txt`.
