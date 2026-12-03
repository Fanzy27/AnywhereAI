# Getting Started & Self-Hosting

AnywhereAI is a **self-hosted personal AI platform**. You run a lightweight personal Hub server (`@anywhereai/core` + `@anywhereai/agents`) on your own Linux server or local machine, install the same **AnywhereAI App** on your computers and phones, and bring your own LLM providers and CLI agents.

> **Just want to explore the UI first?** Jump straight to [Instant Local Demo](#instant-local-demo-no-server-required) — the web app ships with a complete bilingual interactive demo dataset.

---

## Prerequisites

| Component | Requirement |
| --- | --- |
| **Runtime** | Node.js `>= 24.9` (Node 24.22+ recommended; see `.nvmrc`) |
| **Database** | PostgreSQL 16+ (optional `pgvector` extension for hybrid semantic + keyword search) |
| **Desktop App** | macOS (Apple Silicon / Intel), Windows (x64), or Linux (AppImage / `.deb`) |
| **Mobile App** | Android (APK / Capacitor) or iOS (Xcode + Swift Package Manager / TestFlight) |
| **LLM / Agents** | Any OpenAI-compatible, Anthropic, or DeepSeek API key — plus any local CLI agents already installed on your machines (Claude Code, Codex, Gemini CLI, OpenCode, etc.) |

---

## Instant Local Demo (No Server Required)

Try the full AnywhereAI desktop and mobile interface in under a minute using built-in fictional demo data:

```bash
git clone https://github.com/Fanzy27/AnywhereAI.git
cd AnywhereAI

# Start the web client in demo mode
cd web
npm install
npm run dev
```

Open **http://127.0.0.1:5173/?aa-demo** in your browser.

- Switch between **English / 中文** and **Light / Dark** themes in **Settings → Appearance & language**.
- Press **`⌘K` / `Ctrl+K`** to open the global command palette.
- Click any to-do, approval card, project document, or agent session to explore the live interactive flows.

---

## Self-Hosting Your Personal Hub Server

For 24/7 operation (always-on Super Agent, cloud information source connectors, Web Push notifications, and multi-device sync), deploy the Hub on a personal Linux VPS or home server.

### 1. One-Command Prebuilt Linux Server Install (Recommended)

No `git clone`, no local Node 24 installation, and no `npm ci` on your server. Run `install-server.sh` on a fresh Linux `x86_64` or `arm64` host (as `root`). It automatically fetches the matching prebuilt unified bundle (**Core + Web UI + 24/7 Chief Super Agent + embedded PostgreSQL**), provisions `anywhereai-core` and `anywhereai-chief` systemd services, sets up phone-ready HTTPS, and prints a one-time **Connection Card** + `anywhereai://connect` deep link:

```bash
# Public VPS without a domain — automatically issues Let's Encrypt shortlived public-IP HTTPS (auto-renews every 6h):
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh | sudo bash

# With your own domain + automatic Caddy HTTPS:
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
  | sudo bash -s -- --domain hub.example.com --email you@example.com

# Behind NAT or firewall blocking 80/443 (Tailscale HTTPS):
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
  | sudo bash -s -- --tunnel tailscale

# Mainland China / restricted networks (automatic mirror fallback is built in; or specify explicitly):
curl -fsSL https://ghfast.top/https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
  | sudo bash -s -- --mirror https://ghfast.top/
```

> Re-running `install-server.sh` is idempotent and upgrades your installation cleanly without touching your Postgres database or Markdown Vault. Once paired in the Desktop App, saving your Model API automatically syncs to the remote 24/7 Chief — no manual `/etc/anywhereai/chief.env` editing is required.

### 2. Building Your Own Server Bundle from Source (Optional)

If you want to package a custom server tarball yourself (requires Node >= 24.9):

```bash
npm ci && npm run build
(cd agents && npm run build)
(cd web && npm ci && npm run build)
node ops/build-server-bundle.mjs --arch x64 --install-deps --out ./dist
sudo bash ops/install-server.sh --bundle ./dist/anywhereai-server-linux-x64.tar.gz --domain hub.example.com
```

### 3. Verify Server Health

```bash
# systemd hosts:
systemctl is-active anywhereai-core anywhereai-chief
sudo cat /var/lib/anywhereai-chief/node/status.json
# container / non-systemd hosts:
# /opt/anywhereai/bin/anywhereai-ctl status

curl https://<your-domain-or-ip>/healthz
# => {"ok":true}
```

> **Using your own AI Agent to install or upgrade?** Point Claude Code, Codex, Cursor, or Antigravity at [AGENT_INSTALL.md](../AGENT_INSTALL.md).

---

## Upgrading AnywhereAI (Server & Clients)

Recommended upgrade order: **upgrade the 24/7 Server first, then upgrade your Desktop & Mobile clients**. All upgrades are in-place and preserve your data, Markdown Vault, model configuration, and device pairings — **no re-pairing is needed**.

### 1. Upgrading the 24/7 Linux Server

`install-server.sh` is fully idempotent: it unpacks the new release into `/opt/anywhereai/releases/<timestamp>`, atomically updates `/opt/anywhereai/current`, applies any new Postgres migrations automatically, preserves `/var/lib/anywhereai/data` (database + Markdown Vault), `/etc/anywhereai/*.env`, `/var/lib/anywhereai-chief/`, and TLS certificates, self-heals any missing/expired Chief device token, restarts `anywhereai-core` and `anywhereai-chief`, and verifies both services are healthy before exiting.

- **Option A — Built-in AI Maintenance Assistant**: In the Desktop App, open **Settings → Server → Maintain server with AI** and ask it to upgrade the server.
- **Option B — Re-run `install-server.sh` on the server** (pass the same `--domain`, `--tunnel`, `--intranet`, or `--mirror` flags you originally used; existing `AA_PORT` and `AA_HOST` in `/etc/anywhereai/core.env` are preserved automatically):

```bash
# Upgrade to latest release (default public-IP HTTPS):
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh | sudo bash

# Upgrade with your original custom domain:
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
  | sudo bash -s -- --domain hub.example.com --email you@example.com

# Upgrade via China mirror:
curl -fsSL https://ghfast.top/https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
  | sudo bash -s -- --mirror https://ghfast.top/

# Upgrade to a specific release tag (e.g. v0.2.0):
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/download/v0.2.0/install-server.sh \
  | sudo env AA_RELEASE_TAG=v0.2.0 bash

# Offline upgrade from a locally downloaded or custom-built tarball:
sudo bash ops/install-server.sh --bundle /tmp/anywhereai-server-linux-x64.tar.gz --domain hub.example.com
```

> **Upgrading from early `v0.1.0`?** Re-running the latest `install-server.sh` automatically fixes Chief model sync and provisions a durable `/var/lib/anywhereai-chief/node/device-token.json` (clearing any expired `AA_PAIR_CODE`). Once upgraded, open **Settings → Server** in Desktop — if Chief still shows standby, click **Sync model to Chief** once and it will appear in the top-left Agent list within seconds.

> **Previous release snapshots**: Older unpacked bundles remain under `/opt/anywhereai/releases/<timestamp>/`. Note that database migrations run forward on boot, so back up `/var/lib/anywhereai/data` before jumping across major versions if you need guaranteed rollback.

### 2. Upgrading Desktop Client Installers

All Desktop settings, encrypted pairing tokens (`setup-secrets.bin`), agent selections, and Local Edition data live in your user data directory outside the application bundle — overwriting the app keeps everything intact.

- **macOS (`.dmg`)**:
  1. Quit AnywhereAI completely (`⌘Q`).
  2. Download the latest `AnywhereAI-mac-arm64.dmg` (Apple Silicon) or `AnywhereAI-mac-x64.dmg` (Intel) from [GitHub Releases](https://github.com/Fanzy27/AnywhereAI/releases/latest).
  3. Open the `.dmg`, drag **AnywhereAI.app** into `/Applications`, click **Replace**, and reopen.
  *(CLI update on macOS:)*
  ```bash
  osascript -e 'quit app "AnywhereAI"' 2>/dev/null || true
  ARCH=$([ "$(uname -m)" = "arm64" ] && echo "arm64" || echo "x64")
  URL="https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-mac-${ARCH}.dmg"
  curl -fsSL "$URL" -o /tmp/AnywhereAI.dmg || curl -fsSL "https://ghfast.top/${URL}" -o /tmp/AnywhereAI.dmg
  MOUNT=$(hdiutil attach /tmp/AnywhereAI.dmg -nobrowse | awk '/\/Volumes\// {for (i=3;i<=NF;i++) printf "%s%s",$i,(i<NF?" ":""); print ""}' | tail -n 1)
  rm -rf /Applications/AnywhereAI.app && cp -R "${MOUNT}/AnywhereAI.app" /Applications/AnywhereAI.app
  hdiutil detach "$MOUNT" -quiet && rm -f /tmp/AnywhereAI.dmg
  open /Applications/AnywhereAI.app
  ```
- **Windows (`.exe`)**:
  1. Exit AnywhereAI completely (right-click the system tray icon → **Quit**).
  2. Download and run the latest `AnywhereAI-win-x64.exe` — it upgrades the existing installation in place.
- **Linux Desktop (`.deb` / `.AppImage`)**:
  - **`.deb`**:
    ```bash
    curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-linux-x64.deb -o /tmp/AnywhereAI.deb
    sudo apt install -y /tmp/AnywhereAI.deb && rm -f /tmp/AnywhereAI.deb
    ```
  - **`.AppImage`**: Quit the running app, download the latest `AnywhereAI-linux-x64.AppImage`, `chmod +x`, and overwrite your previous `.AppImage`.

### 3. Upgrading Mobile & Web Clients

- **Android (`.apk`)**: Download the latest `AnywhereAI-android.apk` from [GitHub Releases](https://github.com/Fanzy27/AnywhereAI/releases/latest) and install over the existing app (all pairings and settings stay intact).
- **iOS (TestFlight)**: Open **TestFlight** and tap **Update** on AnywhereAI.
- **Web / PWA**: Bundled directly inside the Server package (`/opt/anywhereai/current/web`), so it updates automatically when you upgrade the Server — hard-refresh the browser (`⌘⇧R` / `Ctrl+Shift+R`) or reopen the PWA.

### 4. Upgrading a Source Checkout (Developers)

```bash
git pull --ff-only
npm ci && npm run build
(cd agents && npm run build)
(cd web && npm ci && npm run build)
```

---

## Installing & Pairing Clients

### Desktop App (macOS / Windows / Linux)

The desktop app plays three roles at once: **UI client**, **Device Node** (exposing local files, PTY terminal, browser, and tools to your Super Agent with per-tier permissions), and **Local Agent Host** (discovering and driving Claude Code, Codex, and 28+ ACP CLI agents).

```bash
cd desktop
npm install
npm run start          # Build web UI and launch Electron locally

# Build native installers
npm run dist:mac       # macOS .dmg (Apple Silicon / Intel)
npm run dist:win       # Windows installer (.exe)
npm run dist:linux     # Linux AppImage & .deb
```

On first launch, paste the **Connection Card** printed by the server installer. Your desktop connects outbound over WSS using a scoped device token (no inbound ports required on your computer) and automatically scans installed local CLI agents.

See [BUILD.md](../../BUILD.md) for code signing, notarization, and global hotkey details (`Ctrl/⌘ + Shift + Space` for Quick Capture).

### Mobile Companion App (Android / iOS)

The mobile app is a lightweight companion for monitoring progress, answering blocking approvals, triaging your inbox, managing your calendar, and chatting with any agent on any machine while away from your desk.

1. Build or install the mobile shell (see [mobile/README.md](../../mobile/README.md) for Android APK & iOS Swift Package Manager steps).
2. On your desktop or web app, open **Settings → Devices → Pair new device** to generate a single-use connection code (with QR code).
3. On Android, scan the QR code directly; on iOS, paste the connection code or open the `anywhereai://` deep link.

> **Web / PWA:** Any modern mobile or desktop browser can also connect directly to your Hub URL and enable native **VAPID Web Push** notifications (including iOS 16.4+ Add-to-Home-Screen PWA) with zero Apple/Google push relay setup.

---

## First-Run Onboarding & Starter Packs

When you initialize your personal workspace, AnywhereAI lets you choose one of four bilingual **Starter Packs** to bootstrap your Home workbench, directory layout, and `AGENTS.md` writing guides:

| Pack | Designed For | Initial Focus & Directories |
| --- | --- | --- |
| **`general`** | Everyday work & life *(default)* | Schedule, to-dos, recent docs, Needs You, Quick Capture · `notes/`, `journal/` |
| **`researcher`** | Papers, experiments & literature | Weekly deadlines, reading queue, project momentum, agent status · `research/`, `experiments/`, `projects/` |
| **`developer`** | Software engineering & agent fleets | Active tasks, running sessions, dev commands, projects · `dev/`, `projects/` |
| **`student`** | Courses, assignments & exams | 3-day schedule, homework tracker, deadlines, weekly progress · `courses/`, `journal/` |

You can customize your layout anytime through natural conversation (`/customize-docs`) or safely switch/reset packs with a diff preview and one-click Undo. See [Markdown Vault & Starter Packs](documents.md).

---

## Development & Verification

```bash
# Run workspace builds, typechecks, and unit test suites
npm run build
npm run typecheck
npm test

# Web UI checks (TypeScript, i18n key parity, AGENTS.md guides, starter packs, unit tests)
cd web
npm run check:i18n
npm run check:guides
npm run check:presets
npm test
```

## Next Steps

- [Core Features Guide](features.md) — Tour every screen and workflow
- [Architecture & Security](architecture.md) — Understand how Core, Chief, and Device Nodes fit together
- [Multi-Agent & Device Federation](agents-and-devices.md) — Connect Claude Code, Codex, 28+ ACP CLIs, SSH hosts & MCP servers
- [Information Sources & Monitoring](sources.md) — Connect Gmail, Outlook, Feishu, Slack, Discord, Telegram & WeChat
