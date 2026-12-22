## AnywhereAI v0.2.0-dev.1 (Pre-release)

> **Pre-release Preview / 预发布预览版**: This build is marked as a GitHub Pre-release (`make_latest=false`) and will **not** be pushed to `v0.1.x` stable installations via automatic updates.

Personal, self-hosted AI chief of staff for work and life — across macOS, Windows, Linux, Android, iOS, and 24/7 Linux servers.

---

### What's New in v0.2.0-dev.1 / 更新内容

- **Microkernel & AI-Native Plugin Architecture (`0.2.0` Phase 0–5)**:
  - Stateless dual-entry MCP (`anywhere` + `/api/v1/mcp/gateway` `aa`) with frozen per-session tool epochs, 5-layer slotted Prompt Compiler, `sensitive` session hard isolation, out-of-process Sidecar host isolation, 16-primitive SDUI v1, and sandboxed `aa-plugin://` companion views.
  - Built-in official plugins (`anywhere.reports`, `anywhere.sources`, `anywhere.inbox`, `anywhere.daily`, `anywhere.docs`) with symmetric data export/import migration and adaptive UI folding.
  - Serverless GitHub-Native Plugin Marketplace (`#/settings/plugins`, A+C Store workbench, curated bundles, pre-install AI-native impact preview, `.aaplug` packaging & sideloading, Ed25519 + Merkle verification, 15-min ETag kill-switch, `@anywhereai/plugin-sdk@1.0.0`, `@anywhereai/create-plugin`, `@anywhereai/plugin-cli`).
- **Flagship Workbenches & UX Refinements**:
  - **Git & Worktree Workbench (`community.orca-git`)**: 6-layer hardened Git verbs, Worktree Allocation Saga, safe branch-preserving cleanup & remount, human-gated `--no-ff` merge, and unified Inspector Git tab.
  - **Literature Workbench (`community.literature` v2.0.0)**: Hairline Zotero-style tree-table, PDF reader + grounded AI sidebar, `paper://` deep-linking, and `sensitive` privacy gate.
  - **Settings v2, File Reveal & Composer History**: Redesigned 2-group Settings & QuickSettings popover, cross-platform native Reveal in Finder / Explorer / File Manager, and Up/Down composer prompt history in chat.
- **Reliability, Token Analytics & Media Normalization**:
  - **Bot Keeper Resilience**: Eliminated spurious circuit breaker trips on idle ACP/Claude exits and transient 5xx MCP probes, with automatic recovery on host reconnect.
  - **Complete Token Usage Ledger (`0107`)**: Accurate multi-Bot accounting across switched executors, DSH aliases, forks, and deleted sessions with Claude prelude deduplication.
  - **Cross-Adapter Image Normalization**: Magic-byte sniffing, format normalization, XSS/disguised-MIME blocking, and localized media error passthrough across Claude, Codex, ACP, and DSH.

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

> Stable `releases/latest` remains on `v0.1.9`. To test `v0.2.0-dev.1` on a staging server, download artifacts explicitly from the `v0.2.0-dev.1` release tag instead of `/releases/latest`.

SHA-256 checksums for all artifacts are published in `SHA256SUMS.txt`.
