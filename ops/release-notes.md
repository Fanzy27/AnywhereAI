## AnywhereAI v0.2.0-dev.3 (Pre-release)

> **Beta Pre-release / 测试版预发布 (`channel: beta`)**: This build is published to the **`beta`** update channel (`prerelease=true`, `make_latest=false`) and will **not** be pushed to `stable` (`v0.1.x`) installations. Stable `/releases/latest` remains on `v0.1.10`.

Personal, self-hosted AI chief of staff for work and life — across macOS, Windows, Linux, Android, iOS, and 24/7 Linux servers.

---

### What's New in v0.2.0-dev.3 / 本次更新

- **Dual Update Channels (`stable` / `beta`) & Unified "Update & Restart" Flow / 正式版与测试版双更新通道**：
  - Added opt-in **Beta (`beta`)** update channel support across Desktop, Mobile, Web hot-updater, and 24/7 Linux Server self-upgrade (`update-manifest.json` `channel: "beta"`), keeping `stable` users strictly isolated on `v0.1.x` with Ed25519 signature verification, controlled `beta -> stable` rollback, and `0.2.0-0` Web hot-bundle floor compatibility across `0.2.0-dev.*` desktop shells.
  - Aligned update reminder popups and Settings update actions ("Update & Restart" / "Download & Update") with live in-app installation capability across native, Web hot-reload, and linked remote server upgrades.
- **Personal Computer as Server for Mobile Remote Connection / 个人电脑作为服务器（手机远程连接三模式）**：
  - Connect iPhone/Android directly to a macOS/Windows/Linux desktop running in Local Mode without a cloud VPS via three hardened modes: **Tailscale HTTPS** (one-click `tailscale serve` probe, port-drift self-heal, conflict guard, never public Funnel), **Custom HTTPS Tunnel** (Cloudflare Tunnel / frp / Caddy with cryptographic HMAC challenge & DNS-rebinding SSRF protection), and **Same-Wi-Fi LAN Direct** (isolated RFC1918 listener with strict `Host`/`Origin` allow-lists and per-IP pairing rate limits), plus optional sleep prevention (`powerSaveBlocker`).
- **Fast Offline Recovery & "Reconnect Now" / 电脑与手机断网秒级重连及「立即重连」**：
  - End-to-end wake and network-change recovery across Desktop, Web, Mobile, and `DeviceNode`: flushes stale pooled keep-alive sockets while preserving active in-flight writes and POST Streamable HTTP MCP calls, probes live SSE streams before tearing down healthy connections, resets WebSocket backoff immediately on OS wake, and adds a one-click **Reconnect Now** action on connection banners.
- **Zero-Cloud-Hub Direct Local & Relayed SSH File/Terminal Routing / 本地目录与本机中转 SSH 文件及终端直连**：
  - File tree browsing, file previews, Git diffs, and interactive terminals targeting the local Desktop machine or an SSH host relayed by the current Desktop now route directly through the local loopback gateway (`local-fs-gateway` & local PTY/SSH relay) with zero Cloud Hub round-trips and strict symlink/traversal confinement.
- **Antigravity (`agy`) Full-Permission Mode Fix / 修复 `agy` 切换最高权限报 `Auto mode is not available`**：
  - Mapped the `antigravity` ACP dialect's `full` permission tier to `turbo` (instead of unsupported `auto`) with graceful mode-switch fallback on ACP peers.
- **Unified Plugin Developer Framework & Bundled Flagship Plugins / 统一插件框架升级与内置 Git / 文献管理工作台**：
  - Bundled **Git & Worktree (`community.orca-git`)** and **Literature Management (`community.literature`)** out-of-the-box in Plugin Marketplace Discover (`#/settings/plugins`) and prebuilt Desktop/Server bundles (`verify-server-bundle` enforced).
  - Upgraded the third-party plugin runtime with secondary sidebar navigation, Today SDUI `homeWidgets`, Command Palette plugin navigation, `webviewBridge` query params / `chat.sendPrompt` / `ui.openViewer` / multi-file relative CSS & JS inlining for opaque Web/Android `srcDoc` webviews, referentially stable `keepMounted` Inspector tabs & `MessageChannel` ports, and end-to-end `when.botTemplates` projection.
- **Classic 2×2 Right-Sidebar Tab Layout & React Hook Stability / 恢复右侧边栏 2×2 大标签布局与 Hook 稳定性加固**：
  - Restored the spacious 2×2 large-card tab header in the right sidebar (`Inspector`) while preserving dynamic plugin tabs and `replacesCoreTab` switching, and fixed conditional hook ordering (`React #310`) in Chat `SessionList` and `CalendarSyncDrawer`.

---

### Downloads / 安装包下载

| Platform | File | Notes |
|---|---|---|
| **macOS (Apple Silicon / M1–M4)** | `AnywhereAI-mac-arm64.dmg` | Developer ID signed & Apple notarized; includes embedded local server |
| **macOS (Intel)** | `AnywhereAI-mac-x64.dmg` | Developer ID signed & Apple notarized; includes embedded local server |
| **Windows (x64)** | `AnywhereAI-win-x64.exe` | NSIS installer; includes embedded local server |
| **Linux Desktop (x64)** | `AnywhereAI-linux-x64.AppImage` / `.deb` | Includes embedded local server |
| **Android** | `AnywhereAI-android.apk` | Beta pre-release APK (`versionCode 201`); pairs via QR code or connection code |
| **iOS** | **TestFlight** (or Safari PWA) | Internal TestFlight beta only (never App Store production) |
| **Linux 24/7 Server (x64 / arm64)** | `anywhereai-server-linux-{x64,arm64}.tar.gz` | Prebuilt self-contained bundle (Core + Web + 24/7 Chief + embedded PostgreSQL) |

---

### Beta Channel Installation Notes / 测试版安装说明

> Stable `releases/latest` remains on `v0.1.10`. Existing `0.2.0-dev.*` users or installations switched to the **Beta (`beta`)** channel in **Settings › Updates** can update directly in-app, or install manually from the `v0.2.0-dev.3` release assets below.

SHA-256 checksums for all artifacts are published in `SHA256SUMS.txt`.
