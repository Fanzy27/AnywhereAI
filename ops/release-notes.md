## AnywhereAI v0.2.0-dev.4 (Pre-release)

> **Beta Pre-release / 测试版预发布 (`channel: beta`)**: This build is published to the **`beta`** update channel (`prerelease=true`, `make_latest=false`) and will **not** be pushed to `stable` (`v0.1.x`) installations. Stable `/releases/latest` remains on `v0.1.10`.

Personal, self-hosted AI chief of staff for work and life — across macOS, Windows, Linux, Android, iOS, and 24/7 Linux servers.

---

### What's New in v0.2.0-dev.4 / 本次更新

- **Antigravity (`agy`) On-Demand Terminal Fork Handoff (`Fork in Antigravity CLI`) / Antigravity 终端按需分叉交接**：
  - Hand off any running or idle Antigravity session into an interactive terminal with one click: triggers ACP `session/fork`, atomically exports snapshot-verified SQLite+WAL, `brain/` (including subagent/swarm brains), and `annotations/` into `~/.gemini/antigravity-cli`, cleans up the temporary source fork so Antigravity Desktop stays uncluttered and the original chat remains untouched, and launches standard `agy --conversation <forkRef>` (supports local & SSH-relayed nodes, blocks isolated subordinate Bots with `E_FORBIDDEN`).
- **End-to-End Transport Reset & Anti-"Fake Online" Reconnect Recovery / 全链路断网与「假在线」传输重置自愈**：
  - Eliminated "Hub timeout / fake online / unable to reconnect" states across Web, Mobile, Desktop, and Core: unified `transportReset` cancels zombie background polls, caps background GET concurrency so chat sends are never head-of-line blocked, detects half-open REST timeouts via `/healthz` gating even while SSE appears open, and rotates Desktop `restHttpAgent` socket pools while preserving active in-flight POST writes.
- **Minimalist Single-Line File Preview Header & `⋮` Menu / 右侧栏极简文件预览顶栏与面包屑导航**：
  - Streamlined the right-sidebar file preview bar into a clickable single-line path breadcrumb trail (`root › folder › file` with responsive `…` collapsing, semantic file icons, and fail-closed cross-device/UNC/attachment guards) paired with a clean 3-icon action cluster (`⋮` More menu for Copy absolute path, Download, Search in PDF/CSV/Text, OS-native Show in Finder / File Explorer / File Manager, Source/Preview toggle, Copy content, Open in new tab; `↻` Refresh; `☰` Directory tree toggle).
- **Clean Interactive HTML Preview & Unified Top-Right True Fullscreen / 精简交互 HTML 预览栏与右上角真全屏**：
  - Removed the redundant inner HTML preview toolbar while preserving strict opaque-origin CSP sandbox isolation (`default-src 'none'; connect-src 'none'`), and unified top-right true fullscreen across Chat, Inspector, Docs, Inbox, Acceptance, and Mobile drawers with main-frame Electron fullscreen permission guards and layered `Escape` priority.
- **Composer-Docked Circuit Breaker Capsule (Scheme D) / 输入框底坞琥珀色熔断胶囊**：
  - Replaced bulky circuit-breaker banners with a compact composer-docked amber capsule featuring upward-expanding diagnostics, automatic credential/token/path redaction, one-click diagnostic copy, inline fallback confirmation, cross-Bot race protection, and friendly ACP resume-fallback notices.
- **Visual Polish ("De-AI-ify" Plan A) & Streamlined READMEs / 界面视觉克制化精修与中英文 README 精简**：
  - Refined typography, surface contrast, badges, cards, proposals, inbox, settings, token usage, and Today views across light/dark themes and all 5 accent palettes (WCAG 2.1 AA verified), and streamlined `README.md` / `README.zh-CN.md`.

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

> Stable `releases/latest` remains on `v0.1.10`. Existing `0.2.0-dev.*` users or installations switched to the **Beta (`beta`)** channel in **Settings › Updates** can update directly in-app, or install manually from the `v0.2.0-dev.4` release assets below.

SHA-256 checksums for all artifacts are published in `SHA256SUMS.txt`.
