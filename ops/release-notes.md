## AnywhereAI v0.1.9

Personal, self-hosted AI chief of staff for work and life — across macOS, Windows, Linux, Android, iOS, and 24/7 Linux servers.

---

### What's New in v0.1.9 / 更新内容

- **Codex ACP Model & Reasoning Effort Split (`E_MODEL_UNSUPPORTED` / `E_EFFORT_UNSUPPORTED`)**: Properly splits Codex ACP composite `model[effort]` / `reasoning_effort` configurations and preserves structured `E_MODEL_UNSUPPORTED` and `E_EFFORT_UNSUPPORTED` error codes end-to-end with localized messages in Desktop & Web.
- **Clean Session Detach from Projects**: Removing a session from a project now clears ownership completely (`project_id = NULL`, `project_pin = 'detached'`, `no_project = true`) so it is never re-captured by `cwd`, while keeping existing historical session working directories untouched.
- **Upgraded `@` Session Mention Picker & Structured `sessionId` References**: Searches all non-archived sessions before truncating, gives Agents and Sessions independent result quotas so neither crowds out the other, passes structured real `sessionId` references end-to-end through Hub/queue/delivery, and hardens privacy and project-bot isolation.
- **Reuse Original DSH Project Keeper When Switching Back from ACP (#46, thanks `@DobyChao`)**: Recovers device-scoped DSH keeper ownership from switch history for pre-migration installations, rejects unverified aliases, rechecks session activity under row locks before rebinding, prefers logical `botId` preferences on `/api/v1/agents`, and maps structured `E_CONFLICT(reason='bot_name_taken')` cleanly.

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
