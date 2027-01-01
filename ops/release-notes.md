## AnywhereAI v0.2.0-dev.6 (Pre-release)

> **Beta Pre-release / 测试版预发布 (`channel: beta`)**: This build is published to the **`beta`** update channel (`prerelease=true`, `make_latest=false`) and will **not** be pushed to `stable` (`v0.1.x`) installations. Stable `/releases/latest` remains on `v0.1.10`.

Personal, self-hosted AI chief of staff for work and life — across macOS, Windows, Linux, Android, iOS, and 24/7 Linux servers.

---

### What's New in v0.2.0-dev.6 / 本次更新

- **Multi-Version Agent CLI Compatibility (Aligned with Orca `orcad-server.js`) / CLI 多版本自适应兼容与诊断重构**：
  - Unified structured CLI version probing, capability/flag negotiation, stepwise unknown-flag fallback, stdin-only prompt delivery, Windows `.cmd` shim unwrapping, and secret redaction across Claude Code (SDK & CLI streaming), Codex, ACP dialects, and Desktop Bootstrap Agent (`CliCompatBadges`, one-click `Force re-check`, and hard circuit-breaker protection against unsupported CLI versions).
- **Generalized Plugin Framework & Bot Tier/Isolation Architecture (ADR-1..8 + Wave 1B) / 插件框架通用化与 Bot 隔离分级体系重构**：
  - Landed the 4-tier Bot policy compiler (`0109_bot_tier_policy_and_wake_hardening.sql`), unified declarative signal/event dispatcher (`docs.committed`, `host.events.emit`, `host.bots.wake` ACLs, IANA timezone cron scheduler), durable session taint tracking (`session_taint_state` & single-use bound approvals), and two-phase queue wake delivery with expired-lease atomic claim recovery.
- **Strict Hub MCP Parameter Validation (Zero Silent Drops) / Hub MCP 全量严格入参校验与契约优化**：
  - Enforced `.strict()` (`additionalProperties: false`) across all 37/37 Hub MCP tool schemas with canonical parameter suggestions, placed Steward `message` at line 1 above Context Transfer Packets in `agent_send`, and eliminated false-positive `premature_in_flight_review_blocked` holds on completed status reports.
- **Right-Sidebar PDF Quote/Review Anchors & Literature Empty-Library Persistence / 右侧栏普通 PDF 预览划词引用/批注标记与文献库清空防回灌**：
  - Added page-anchored quote & review comment badges directly on standard right-sidebar PDF previews (automatically invalidated when the underlying file updates) with pagination fixes, and prevented `community.literature` from re-seeding starter papers after a user intentionally empties the library.
- **Review Comment & Quote Polish + Older-Hub Compatibility / 引用与批注浮卡交互精修及旧版中枢直连兼容**：
  - Added 4-view inline review comment/quote inspection & editing popovers, right-edge `+` hover comment affordance, and partial JSONB index `0110_deliveries_review_annotations_idx.sql`; clients connected to older Hubs (`<= 0.2.0-dev.4`, e.g. `0.2.0-dev.3`) automatically fall back to sanitized client `[Anywhere Pre-Turn Context]` injection + local sent-overlay recovery (with automatic deduplication once the Hub upgrades).
- **Chat Typing Scroll Stability & Today Todo Toggle Anti-Jitter / 输入框打字防跳动与今日界面勾选待办防抖动**：
  - Locked composer dock height across IME commits/deletions, switched `@`/slash menus to floating layout, stabilized symmetric `ResizeObserver` anchoring and memoized `Transcript` props so typing never jumps the conversation above, and eliminated horizontal/vertical layout jitter when completing todos on the Today screen.

---

### Upgrade & Compatibility Notes / 升级与兼容提示

- **Database Migrations / 数据库迁移**：Upgrading a Hub to `0.2.0-dev.6` applies idempotent migrations `0109_bot_tier_policy_and_wake_hardening.sql` and `0110_deliveries_review_annotations_idx.sql` automatically on startup.
- **Connecting `0.2.0-dev.6` Clients to Older Hubs / 新客户端连接旧版 Hub**：`0.2.0-dev.6` Desktop/Web/Mobile clients remain backward-compatible with `0.2.0-dev.3`–`0.2.0-dev.5` Hubs (including `agy` direct connections and review comment/quote fallback), though upgrading the Hub is recommended to unlock server-side `0109`/`0110` policies, strict MCP schemas, and cross-device review comment persistence.

---

### Downloads / 安装包下载

| Platform | File | Notes |
|---|---|---|
| **macOS (Apple Silicon / M1–M4)** | `AnywhereAI-mac-arm64.dmg` | Developer ID signed & Apple notarized; includes embedded local server |
| **macOS (Intel)** | `AnywhereAI-mac-x64.dmg` | Developer ID signed & Apple notarized; includes embedded local server |
| **Windows (x64)** | `AnywhereAI-win-x64.exe` | NSIS installer; includes embedded local server |
| **Linux Desktop (x64)** | `AnywhereAI-linux-x64.AppImage` / `.deb` | Includes embedded local server |
| **Android** | `AnywhereAI-android.apk` | Beta pre-release APK (`versionCode 200`); pairs via QR code or connection code |
| **iOS** | **TestFlight** (or Safari PWA) | Internal TestFlight beta only (never App Store production) |
| **Linux 24/7 Server (x64 / arm64)** | `anywhereai-server-linux-{x64,arm64}.tar.gz` | Prebuilt self-contained bundle (Core + Web + 24/7 Chief + embedded PostgreSQL) |

---

### Beta Channel Installation Notes / 测试版安装说明

> Stable `releases/latest` remains on `v0.1.10`. Existing `0.2.0-dev.*` users or installations switched to the **Beta (`beta`)** channel in **Settings › Updates** can update directly in-app, or install manually from the `v0.2.0-dev.6` release assets below.

SHA-256 checksums for all artifacts are published in `SHA256SUMS.txt`.
