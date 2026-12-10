## AnywhereAI v0.1.2

Personal, self-hosted AI chief of staff for work and life — across macOS, Windows, Linux, Android, iOS, and 24/7 Linux servers.

---

### What's New in v0.1.2 / 更新内容

- **Bot Execution Platform & Isolated Executors**: Server-authoritative Bot Registry with lossless `server ↔ local` execution mode switching and handoff, isolated Claude Code / Codex / Antigravity ACP executors with per-Bot credentials, circuit-breaker fallback, external webhook/Remote-MCP Bot connectors, and multi-version CLI profiles (`agent-profiles.json`).
- **Four Security Gates (Host & Vault Hardening)**: Dedicated per-Bot token kinds (`chief`/`monitor`/`reporter`/`project`/`custom`/`external`), end-to-end `agent_access` & `sealed/` document visibility enforcement, Linux `anywhereai`/`anywhereai-chief` systemd user isolation, and strict write path guards with disk rollback.
- **In-App Updates & Safe Server Upgrades**: Desktop in-app updater (SHA-256 + Ed25519 manifest + macOS TeamID verification) and one-click SSH server upgrade (`ops/upgrade-server.sh`) with automatic pre-upgrade PostgreSQL backup, atomic release swap, and automatic rollback on failure.
- **UX & Collaboration Upgrades Across All Views**: Redesigned Bot executor picker & settings, in-chat inline acceptance cards and work-order collaboration, middle-node session fork support, LiveDoc editing/diff/multimodal blocks, Todo Kanban board, full Calendar editor, Inbox triage & snooze, mobile swipe gestures & pull-to-refresh, and unified diagnostics.
- **Faster Startup & Reconnect Reliability**: Local and SSH-relayed devices now come online immediately without blocking on 25s CLI cold-start catalog probes; Chief startup reconciles Bot effort levels safely against provider capabilities so incompatible settings never crash-loop server Bots.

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
