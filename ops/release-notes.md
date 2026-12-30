## AnywhereAI v0.2.0-dev.5 (Pre-release)

> **Beta Pre-release / 测试版预发布 (`channel: beta`)**: This build is published to the **`beta`** update channel (`prerelease=true`, `make_latest=false`) and will **not** be pushed to `stable` (`v0.1.x`) installations. Stable `/releases/latest` remains on `v0.1.10`.

Personal, self-hosted AI chief of staff for work and life — across macOS, Windows, Linux, Android, iOS, and 24/7 Linux servers.

---

### What's New in v0.2.0-dev.5 / 本次更新

- **Right-Sidebar Text Selection Quote & File Review Comments / 右侧栏划词引用与文件行级批注评论**：
  - Select lines or passages directly inside right-sidebar file previews (Markdown, code, text, HTML) and diffs to attach inline **Review Comments** or **Quote Excerpts** into the chat Composer (`ComposerReviewBar` & `ReviewCommentsModal`), supporting pure comment/quote sends, IME-safe keyboard handling, structured pre-turn context injection with envelope/control-character sanitization, and strict cross-device/session isolation.
- **Layered Outer Frame Color Scheme (Scheme A) / 外边框分层配色方案（方案 A）**：
  - Introduced a cohesive outer shell frame + floating content sheet palette across Desktop, Web, and Mobile in both light and dark modes across all 5 accent palettes, with live `<meta name="theme-color">` and Electron titlebar background synchronization.
- **Cross-Session `@` & `ses_*` References / 跨会话 `@` 与 `ses_*` 引用**：
  - Reference related conversations via `@` autocomplete or `ses_*` tokens directly in Composer (`[Referenced Sessions]` context injection), enforcing strict `privacy === 'normal'` isolation and project/Bot scoping so `private`/`sensitive` sessions are never leaked across turns.
- **Neutral Plugin Rename (`community.git-worktree`) & Scheme A Pre-Install Impact Preview / Git Worktree 插件中性化重命名与安装前能力影响预览**：
  - Renamed `community.orca-git` (`orcagit`) to `community.git-worktree` (`gitwt`) with an idempotent upgrade migration (`0108_rename_git_worktree_plugin.sql`) covering installed manifests, placements, storage/blobs, Bot template bindings/approvals/overrides, tool policies, and persisted Inspector tabs, paired with a refined pre-install AI-native impact preview (`PluginImpactPreviewModal`).
- **Clean Tool Process Disclosure Formatting (Scheme C) / 工具调用过程克制化展示（方案 C）**：
  - Streamlined tool execution rows, grouped disclosures, and silent dividers in chat (`OrcaDisclosureRow`, `OrcaToolRun`, `OrcaSilentDivider`, `toolProcessFormat.ts`) for scannable file/command/search summaries without visual clutter.
- **Chief & Subordinate Bot Same-Session Attachment Forwarding / 总管与下属 Bot 同会话附件直传与只读沙箱豁免**：
  - Chief and project stewards can now forward user-uploaded images and files across `agent_send` / `project_dispatch` and inspect session attachments inside read-only sandboxes without path-guard false positives.
- **Keeper Card Preview, Avatar, Send Bubble & Silent `[NO_REPLY]` Filtering / 管家卡片摘要、头像、发送气泡与静默标记过滤**：
  - Filtered internal `[NO_REPLY]` silent turn markers out of session preview summaries, refined user send bubble & Bot avatar hover states, and polished mobile Keeper list previews.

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

> Stable `releases/latest` remains on `v0.1.10`. Existing `0.2.0-dev.*` users or installations switched to the **Beta (`beta`)** channel in **Settings › Updates** can update directly in-app, or install manually from the `v0.2.0-dev.5` release assets below.

SHA-256 checksums for all artifacts are published in `SHA256SUMS.txt`.
