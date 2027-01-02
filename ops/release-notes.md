## AnywhereAI v0.2.0

Personal, self-hosted AI chief of staff for work and life — across macOS, Windows, Linux, Android, iOS, and 24/7 Linux servers.

`v0.2.0` is AnywhereAI's major platform milestone since `v0.1.10`, introducing the **AI-Native Microkernel Plugin Architecture**, **Personal Computer as Server**, **Multi-Version Agent CLI Compatibility**, **4-Tier Bot Isolation & Strict Hub MCP Governance**, **Interactive File/PDF/Reply Selection Quote, Review Comments & Side-Ask**, and **In-Place Message Edit & Conversation Rewind**.

---

### What's New in v0.2.0 / 0.2.0 正式版核心更新

- **AI-Native Microkernel Plugin Architecture & Cryptographic Marketplace / AI 原生微内核插件架构与密码学签名市场**：
  - Decoupled Core into a clean microkernel with 5 toggleable/migratable official plugins (`anywhere.docs`, `anywhere.daily`, `anywhere.inbox`, `anywhere.reports`, `anywhere.sources`), out-of-process Sidecar Host RPC (`kv`, `collections`, `blobs`, `capabilities`, `notifications`, IANA timezone `scheduledJobs`), 5-layer slotted Prompt Compiler with taint-aware context budgets, incremental `aa` MCP Gateway + lazy `aa_plugin_tools`, 16-primitive `sdui/1` & sandboxed `aa-plugin://` webviews, and frozen `@anywhereai/plugin-sdk` `v1.0.0` (`@anywhereai/create-plugin`, `@anywhereai/plugin-cli`, `@anywhereai/plugin-test-kit`).
  - Shipped flagship plugins **`community.git-worktree`** (6-layer hardened Git verbs, Worktree Allocation Saga, `safe_scoped_sink`, side-by-side Diff workbench) and **`community.literature`** (PDF companion reader, durable paper/annotation collections, empty-library persistence without unwanted starter re-seeding), backed by a GitHub-Native Ed25519 + Merkle SHA-256 Registry, 15-minute revocation kill-switch, and Scheme A pre-install impact preview.
- **Personal Computer as Server, Zero-Cloud Local/SSH Routing & Dual Update Channels / 个人电脑作为服务器、本地/SSH 直连与双更新通道**：
  - Pair phones and remote clients directly to your desktop computer via **Tailscale HTTPS** (auto-probe & port-drift self-heal), **Custom HTTPS Tunnel** (HMAC challenge + DNS-rebinding SSRF guard), or **Same-Wi-Fi LAN Direct** (isolated RFC1918 listener + `powerSaveBlocker`).
  - Local directories and desktop-relayed SSH workspaces now route file trees, previews, diffs, and interactive PTY terminals directly over loopback without cloud round-trips, paired with end-to-end `transportReset` reconnect recovery and **`stable` / `beta`** update channels.
- **Multi-Version Agent CLI Compatibility & Antigravity Terminal Fork Handoff / CLI 多版本自适应兼容与 Antigravity 终端按需分叉交接**：
  - Aligned Claude Code (SDK & streaming CLI), Codex, 22 ACP dialects, and Desktop Bootstrap Agent with structured version probing, capability/flag negotiation, stepwise unknown-flag fallback, stdin-only prompt delivery, Windows `.cmd` unwrapping, secret redaction, live `CliCompatBadges` (`Force re-check`), and reliable **`full` / `turbo` session permission persistence** across restarts and session switches.
  - Added one-click **`Fork in Antigravity CLI`** terminal handoff (snapshot-verified SQLite+WAL & `brain/` export to `~/.gemini/antigravity-cli` without cluttering Antigravity Desktop or mutating the parent chat).
- **4-Tier Bot Isolation, Strict Hub MCP Validation & Clean Output Filtering / Bot 四级隔离策略、Hub MCP 全量严格入参校验与静默防泄露**：
  - Landed the 4-tier Bot policy compiler (`0109`), unified declarative signal/event waist (`docs.committed`, `host.events.emit`, `host.bots.wake` ACLs), durable `session_taint_state`, two-phase queue wake delivery, composer-docked amber circuit-breaker capsule, and Chief/Bot same-session attachment forwarding with read-only sandbox exemptions.
  - Enforced `.strict()` across all **37/37** Hub MCP tool schemas (eliminating silent parameter drops), prioritized Steward `message` in `agent_send`, and hardened linear-time filtering against `[NO_REPLY]` and `Inside thought` reasoning fragment leaks across Core, Node, Agents, and Web.
- **Selection Quote, Draft-Scoped File/PDF Review Comments & Agent Reply `Quote ⌘L` / `Side-Ask ⌘E` / 右侧栏文本与 PDF 划词批注、草稿态画布生命周期及回复划句引用与侧边提问**：
  - Select lines or passages in right-sidebar file previews, diffs, and **standard PDF previews** (with automatic file-update anchor invalidation and pagination fixes) to attach inline **Review Comments** or **Quote Excerpts** (`0110`), featuring 4-view inspect/edit popovers, right-edge `+` hover comment buttons, and a clean draft-only canvas lifecycle (clearing preview-canvas badges upon send while preserving full review cards inside chat bubbles).
  - Select any sentence in an Agent reply to trigger **`Quote ⌘L`** (inserts structured quote chip into Composer) or **`Side-Ask ⌘E`** (opens an inline read-only side-question popover without interrupting or polluting the main conversation), plus cross-session `@` / `ses_*` references with strict `privacy === 'normal'` isolation.
- **In-Place Message Edit & Conversation Rewind / 编辑上一条已发送消息并原地回溯会话**：
  - Edit your latest sent message in place to atomically rewind the session timeline (`0111_session_rewind.sql` monotonic `timeline_rev` + native transcript/SQLite rewind or durable one-time context-replay handoff) across multi-device caches without orphaned turns.
- **File Browser Navigation, Breadcrumb Sibling Menus & Visual/Scroll Stability / 文件浏览器前进后退与同级面包屑菜单及打字/今日零抖动**：
  - Upgraded the right-sidebar file browser with **Back / Forward / Up to Parent** navigation buttons, stable project-root-anchored breadcrumbs, and 1:1 sibling folder/file dropdown menus, alongside unified top-right true fullscreen, layered outer frame color scheme (Scheme A), clean tool process disclosure (Scheme C), IME-locked Composer typing scroll stability, and jitter-free Today todo completion.

---

### Upgrade & Compatibility Notes / 升级与兼容说明

- **Seamless Upgrade from `v0.1.10` & `v0.2.0-dev.*` / 从旧版平滑升级**：
  - `v0.2.0` publishes `channel: "stable"` (`prerelease: false`) with `webBundle.minNativeVersion: "0.2.0"`, ensuring `v0.1.x` and `v0.2.0-dev.*` Desktop installations perform a full native upgrade rather than loading a mismatched Web hot-bundle onto an older native shell.
  - On first launch, Hub Core automatically runs idempotent PostgreSQL migrations (`0100`–`0111`, including `0109_bot_tier_policy_and_wake_hardening.sql`, `0110_deliveries_review_annotations_idx.sql`, and `0111_session_rewind.sql`).
- **Connecting `v0.2.0` Clients to Older Hubs / 新客户端连接旧版中枢兼容**：
  - `v0.2.0` Desktop/Web/Mobile clients remain backward-compatible when connected to older `0.2.0-dev.3+` Hubs (automatically falling back to client-side pre-turn review/quote context injection and degrading gracefully when newer endpoints like session rewind are absent), though upgrading the Hub to `v0.2.0` is recommended to unlock all server-side features.

---

### Downloads / 安装包下载

| Platform | File | Notes |
|---|---|---|
| **macOS (Apple Silicon / M1–M4)** | `AnywhereAI-mac-arm64.dmg` | Developer ID signed & Apple notarized; includes embedded local server |
| **macOS (Intel)** | `AnywhereAI-mac-x64.dmg` | Developer ID signed & Apple notarized; includes embedded local server |
| **Windows (x64)** | `AnywhereAI-win-x64.exe` | NSIS installer; includes embedded local server |
| **Linux Desktop (x64)** | `AnywhereAI-linux-x64.AppImage` / `.deb` | Includes embedded local server |
| **Android** | `AnywhereAI-android.apk` | Signed release APK (`versionCode 20099`); pairs via QR code or connection code |
| **iOS** | **TestFlight** (or Safari PWA) | Official TestFlight track; pairs via QR code or connection code |
| **Linux 24/7 Server (x64 / arm64)** | `anywhereai-server-linux-{x64,arm64}.tar.gz` | Prebuilt self-contained bundle (Core + Web + 24/7 Chief + embedded PostgreSQL) |

### 1-Line 24/7 Linux Server Install / 一键部署 7×24 Linux 个人服务器

```bash
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh | sudo bash
```

SHA-256 checksums for all artifacts are published in `SHA256SUMS.txt`.
