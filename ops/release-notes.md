## AnywhereAI v0.1.1

Personal, self-hosted AI chief of staff for work and life — across macOS, Windows, Linux, Android, iOS, and 24/7 Linux servers.

---

### What's New in v0.1.1 / 更新内容

- **Linux Server Vault Stability ([#18](https://github.com/Fanzy27/AnywhereAI/issues/18), [#20](https://github.com/Fanzy27/AnywhereAI/pull/20))**: Replaced Node's Linux `fs.watch(..., { recursive: true })` with a safe per-directory watcher in `MarkdownVault` that skips hidden/temp directories and symlinks and ignores transient `EACCES`/`ENOENT` errors — eliminating unexpected `anywhereai-core` crashes during cross-user atomic Vault writes.
- **Vault Observation Retry & Chat Notice Hygiene ([#19](https://github.com/Fanzy27/AnywhereAI/issues/19), [#20](https://github.com/Fanzy27/AnywhereAI/pull/20))**: Added bounded exponential-backoff retries on transient `core.vault.observe` disconnects, stopped spamming red sync banners into chat for read-only/synchronous tool observations, and clarified `cx.notice.vaultSync` copy.
- **Reconnect Receipt Delivery & Session Continuity ([#13](https://github.com/Fanzy27/AnywhereAI/issues/13), [#14](https://github.com/Fanzy27/AnywhereAI/issues/14), [#15](https://github.com/Fanzy27/AnywhereAI/pull/15))**: Fixed turn-ordinal collisions after device reconnects so automatic dispatch receipts reliably wake Chief/Project Bots; preserved running device sessions across transient network/SSH drops and automatically resynced state upon reconnect.
- **Local `dsh` CLI Execution Agent (`dsh-acp`) ([#17](https://github.com/Fanzy27/AnywhereAI/pull/17))**: Added support for discovering and running a locally installed `dsh` CLI (`dsh acp`) as a native execution agent alongside Claude Code, Codex, Cursor, and Antigravity.

---

### Downloads / 安装包下载

| Platform | File | Notes |
|---|---|---|
| **macOS (Apple Silicon / M1–M4)** | `AnywhereAI-mac-arm64.dmg` | Signed & Apple notarized; includes embedded local server |
| **macOS (Intel)** | `AnywhereAI-mac-x64.dmg` | Signed & Apple notarized; includes embedded local server |
| **Windows (x64)** | `AnywhereAI-win-x64.exe` | NSIS installer; includes embedded local server |
| **Linux Desktop (x64)** | `AnywhereAI-linux-x64.AppImage` / `.deb` | Includes embedded local server |
| **Android** | `AnywhereAI-android.apk` | Direct install; pairs via QR code or connection code |
| **iOS** | **TestFlight** (or Safari PWA) | Uploaded automatically to TestFlight; or open your server HTTPS URL in Safari → Add to Home Screen |
| **Linux 24/7 Server (x64 / arm64)** | `anywhereai-server-linux-{x64,arm64}.tar.gz` | Prebuilt self-contained bundle (Core + Web + 24/7 Chief + embedded PostgreSQL) |

---

### 1-Line 24/7 Linux Server Install & Upgrade / 一键部署或升级 7×24 服务端

```bash
# Public VPS without a domain (auto-issues trusted Let's Encrypt shortlived IP HTTPS for mobile & desktop):
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh | sudo bash

# With your own domain:
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
  | sudo bash -s -- --domain hub.example.com --email you@example.com

# Behind Nginx reverse proxy:
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
  | sudo bash -s -- --behind-nginx

# Behind NAT / firewall blocking ports 80/443 (Tailscale HTTPS):
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
  | sudo bash -s -- --tunnel tailscale
```

SHA-256 checksums for all artifacts are published in `SHA256SUMS.txt`.
