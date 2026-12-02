## AnywhereAI v0.1.0

Personal, self-hosted AI chief of staff for work and life — across macOS, Windows, Linux, Android, iOS, and 24/7 Linux servers.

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

### 1-Line 24/7 Linux Server Install / 一键部署 7×24 服务端

```bash
# Public VPS without a domain (auto-issues trusted Let's Encrypt shortlived IP HTTPS for mobile & desktop):
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh | sudo bash

# With your own domain:
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
  | sudo bash -s -- --domain hub.example.com --email you@example.com

# Behind NAT / firewall blocking ports 80/443 (Tailscale HTTPS):
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
  | sudo bash -s -- --tunnel tailscale
```

---

### Highlights / 核心亮点

- **Zero-CLI Onboarding & Conversational Setup Agent**: Download the desktop app, choose **Remote 24/7 Server**, **Connect Existing Server**, or **Local All-in-One Mode**, and let the built-in AI assistant configure your server through natural chat (with native zero-LLM secure credential cards for SSH passwords/keys).
- **Zero-Domain Phone-Ready HTTPS**: `install-server.sh` installs Core + Web + 24/7 Chief together and automatically issues Let's Encrypt public-IP HTTPS with 6-hour auto-renewal so mobile clients work immediately without buying a domain or configuring Tailscale.
- **One-Time Model API Sync**: Configure your Model API once in the client (or reuse your signed-in local Claude Code / Codex) and it encrypts & hot-syncs directly to your remote 24/7 Chief — no manual `.env` editing.
- **Agent-Native Installation**: Hand the GitHub repo URL to Claude Code, Codex, Cursor, or Antigravity (see [`docs/AGENT_INSTALL.md`](docs/AGENT_INSTALL.md)) and it will confirm Local vs Remote mode, install from Releases, verify health, and trigger 1-click pairing via `anywhereai://connect?...`.

SHA-256 checksums for all artifacts are published in `SHA256SUMS.txt`.
