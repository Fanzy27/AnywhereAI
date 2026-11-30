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

### 1. Build Release Bundles

From the repository root on your build machine:

```bash
npm install
npm run build
cd web && npm install && npm run build && cd ..

# Package self-contained Core + Web and Chief runtime tarballs
node ops/build-release.mjs
```

### 2. One-Command Linux Server Install

Run `ops/install-server.sh` on a fresh Linux host (as `root`). It provisions Node 24, systemd services (`anywhereai-core` and `anywhereai-chief`), PostgreSQL integration, optional HTTPS or tunnel routing, and prints a one-time **Connection Card** (URL + pairing code):

```bash
# With your own domain + automatic HTTPS
sudo bash ops/install-server.sh \
  --bundle ./dist/aa-core.tgz \
  --chief-bundle ./dist/aa-chief.tgz \
  --domain hub.example.com \
  --email you@example.com

# Or behind Tailscale / Cloudflare Tunnel
sudo bash ops/install-server.sh \
  --bundle ./dist/aa-core.tgz \
  --chief-bundle ./dist/aa-chief.tgz \
  --tunnel tailscale \
  --public-url https://anywhereai.your-tailnet.ts.net
```

> Re-running `install-server.sh` is idempotent and upgrades your installation cleanly without touching your Postgres database or Markdown Vault.

### 3. Verify Server Health

```bash
curl https://hub.example.com/healthz
# => {"ok":true}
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
