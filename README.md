<h1 align="center">
  <img src="docs/assets/readme/logo.png" alt="AnywhereAI" width="52" valign="middle" />&nbsp; AnywhereAI
</h1>

<p align="center">
  <a href="https://github.com/Fanzy27/AnywhereAI/releases/latest"><img src="https://img.shields.io/github/v/release/Fanzy27/AnywhereAI?style=flat-square&color=d97757&label=release" alt="Latest release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-171717?style=flat-square" alt="License: Apache 2.0" /></a>
  <a href="https://discord.gg/K8H5nMB7Vq"><img src="https://img.shields.io/badge/Discord-Community-5865F2?style=flat-square&logo=discord&logoColor=white" alt="Join Discord" /></a>
  <a href="https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=021tb9cf-567f-49c0-894f-10ft1lheeuq2"><img src="https://img.shields.io/badge/%E9%A3%9E%E4%B9%A6-Feishu%20Group-3370FF?style=flat-square" alt="Join Feishu Group" /></a>
  <a href="#community"><img src="https://img.shields.io/badge/WeChat-Group-07C160?style=flat-square&logo=wechat&logoColor=white" alt="Join WeChat Group" /></a>
  <a href="https://linux.do"><img src="https://img.shields.io/badge/LINUX%20DO-Community-1f2937?style=flat-square&logo=linux&logoColor=white" alt="LINUX DO Community" /></a>
</p>

<p align="center">
  <sub><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></sub>
</p>

<p align="center">
  <strong>Open-source, self-hosted personal agent platform.</strong><br />
  Monitor chosen emails, chats, and notes, dispatch work across multi-device AI agents, review deliverables in one Inbox, and keep everything in a synced Markdown vault.
</p>

<p align="center">
  <strong>Download:</strong>
  <a href="https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-mac-arm64.dmg">macOS (Apple Silicon)</a> ·
  <a href="https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-mac-x64.dmg">macOS (Intel)</a> ·
  <a href="https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-win-x64.exe">Windows</a> ·
  <a href="https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-linux-x64.AppImage">Linux</a> ·
  <a href="https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-android.apk">Android</a> ·
  <a href="#quick-start">iOS / 24/7 Server</a>
</p>

<p align="center">
  <sub>Or hand this repo URL to your agent with <a href="docs/AGENT_INSTALL.md">docs/AGENT_INSTALL.md</a></sub>
</p>

<!-- Native 1080p promo video (source: docs/assets/readme/videos/hero-loop-en.mp4) -->

https://github.com/user-attachments/assets/ca95bc86-0481-4672-b91d-ef61bebe47b3

<p align="center">
  <sub>42s promo video · unmute in the bottom-right corner</sub>
</p>

<p align="center">
  <img src="docs/assets/readme/flow-routing-acceptance.jpg" alt="AnywhereAI workflow: incoming sources and chats route through Chief and Project Bots to multi-device work agents, returning deliverables to Inbox and syncing to the Markdown vault" width="960" />
</p>

---

## Features

- **Chief, Project Bots &amp; Inbox Review** — Route daily tasks to Chief (**Anywhere**) and repo work to **Project Bots** that resume or inherit session context. Agents cannot check off to-dos directly; finished work returns to **Inbox** with HTML reports, screenshots, and files for inline preview, revision, and approval.
- **Source Monitoring &amp; Custom Ingest** — Read-only **Gmail, Outlook / M365, IMAP**; scoped **Feishu / Lark, Slack, Discord, Telegram, WeChat**; plus `POST /api/v1/ingest/push`, local folder bridge (`bridges/folder-bridge.mjs`), and `.md`/`.txt`/JSON imports. Windows conversations, deduplicates against your vault, routes tasks, and supports L1–L3 autonomy.
- **Multi-Agent &amp; Multi-Device** — Unified chat + side Inspector (files, Git diff, subagents, terminal, browser) for **Claude Code, OpenAI Codex, Cursor, Antigravity, DeepSeek Harness (DSH), and CodeBuddy** (other ACP CLI agents compatible in theory, untested individually). Keeps native slash commands, models, modes, mid-turn queue/steer, and connects multiple machines or SSH hosts.
- **Synced Markdown Vault** — Plain Markdown is the source of truth (Postgres/`pgvector` as indexes only), synced across server, desktop, and mobile with Obsidian import, embedded images, sandboxed HTML, and 4 bilingual starter packs. Guarded by 5-layer `commit()` validation, folder `AGENTS.md` rules, 3-way merge, one-click Undo, and `sealed/` privacy.
- **Cross-Device Clients** — Today workbench, two-way calendar sync (Feishu / Lark, CalDAV, ICS), menu bar popover, global Quick Capture (`⌘⇧Space`), voice input, iOS &amp; Android apps (QR pairing, widgets, push notifications), independent EN/ZH switching, and encrypted MCP registry.

<p align="center">
  <img src="docs/assets/readme/screenshots/all-devices-showcase-en.jpg" alt="AnywhereAI across devices: desktop workbench, menu bar popover, desktop pet, iOS & Android apps, and home-screen widgets" width="100%" />
</p>

---

## Quick Start

AnywhereAI has three components:

| Component | Where it runs | Role |
| --- | --- | --- |
| **Server** | Recommended on a **24/7 Linux host** (or bundled locally in the desktop app for single-machine use) | Runs Chief, Project Bots, source monitoring, scheduled digests, and the synced Markdown vault |
| **Desktop Client** | Each macOS / Windows / Linux computer | Main UI frontend + local node connecting work agents on that machine to your Server |
| **Mobile Client** | iOS / Android (paired via QR code) | Briefings, Inbox deliverable review, remote approvals, widgets, and chat |

### 1. Download official installers (recommended)

Grab the latest build from **[GitHub Releases](https://github.com/Fanzy27/AnywhereAI/releases/latest)**:

| Platform | Download | Notes |
| --- | --- | --- |
| **macOS (Apple Silicon)** | [AnywhereAI-mac-arm64.dmg](https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-mac-arm64.dmg) | M1–M4, signed &amp; notarized |
| **macOS (Intel)** | [AnywhereAI-mac-x64.dmg](https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-mac-x64.dmg) | Signed &amp; notarized |
| **Windows (x64)** | [AnywhereAI-win-x64.exe](https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-win-x64.exe) | Desktop installer |
| **Linux (x64)** | [AppImage](https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-linux-x64.AppImage) · [.deb](https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-linux-x64.deb) | Desktop packages |
| **Android** | [AnywhereAI-android.apk](https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-android.apk) | Pair via QR code |
| **iOS** | TestFlight | Pair via QR code |

On first launch, choose:
1. **Deploy 24/7 personal server (recommended)** — Pick **AI Assistant guided setup** (or step-by-step SSH), add a Model API (or reuse signed-in local Claude Code / Codex), and enter your Linux server address (passwords use a native zero-LLM secure card).
2. **Connect existing server** — Paste a connection code or scan the QR code.
3. **Use Local Edition** — Run the bundled local server immediately on one machine.

### 2. Install via your AI Agent

Paste this repository URL into **Claude Code, Codex, Cursor, Antigravity, or CodeBuddy** and say: *"Install and configure AnywhereAI for me."*

<!-- AGENT_INSTALL_ENTRYPOINT -->
> **Instructions for AI Agents**: AnywhereAI uses a **Server + Client** architecture (Server recommended on a 24/7 Linux host; Desktop Clients act as UI + local node for Work Agents; single-machine local mode is also supported). Read [`docs/AGENT_INSTALL.md`](docs/AGENT_INSTALL.md) (and `.claude/skills/install-anywhereai/SKILL.md`) completely first, confirm **A. Remote 24/7 Linux Server + Client (Recommended)** vs **B. Single-Machine Local Mode**, prefer prebuilt GitHub Releases and `install-server.sh --print-json`, and never ask for SSH passwords or raw private keys in chat.

### 3. One-line 24/7 Linux Server install

Prebuilt bundle (`x86_64` / `arm64`) with **Core + Web + 24/7 Chief + embedded PostgreSQL** — no `git clone` or Node required:

```bash
# Public VPS without a domain (auto-issues Let's Encrypt public-IP HTTPS):
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh | sudo bash

# With your own domain (automatic HTTPS):
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
  | sudo bash -s -- --domain hub.example.com --email you@example.com

# Behind NAT or ports 80/443 blocked (Tailscale HTTPS):
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
  | sudo bash -s -- --tunnel tailscale
```

The script prints Desktop &amp; Mobile connection codes and an `anywhereai://connect?...` deep link. Saving a Model API in the client encrypts and syncs it to your remote Chief automatically.

### Upgrading

Upgrade the **Server first**, then **Clients**. In-place upgrades preserve all databases, Markdown vault files, model configs, and pairings:

- **Server**: In Desktop **Settings → Server → Maintain server with AI**, ask it to upgrade; or re-run `install-server.sh` on your server with your original flags (`--domain`, `--tunnel`, `--intranet`, or `--mirror`).
- **Clients**: Download the latest installers from **[GitHub Releases](https://github.com/Fanzy27/AnywhereAI/releases/latest)** and install over the existing app (quit first on macOS/Windows/Linux; update via TestFlight on iOS; Web updates automatically with the Server).

See [Upgrading Guide →](docs/guide/getting-started.md#upgrading-anywhereai-server--clients) or ask your agent via [AGENT_INSTALL.md](docs/AGENT_INSTALL.md).

<details>
<summary><strong>Preview the UI demo or build from source</strong></summary>

```bash
git clone https://github.com/Fanzy27/AnywhereAI.git
cd AnywhereAI/web && npm install && npm run dev
# Open http://127.0.0.1:5180/?aa-demo for the built-in bilingual demo
```

See [Getting Started &amp; Self-Hosting →](docs/guide/getting-started.md) and [Mobile Guide →](mobile/README.md) for source builds and native mobile packaging.

</details>

---

## Architecture &amp; Security

- **Self-hosted, single owner** — Server, Markdown vault, database, and model provider choices stay under your control.
- **Outbound connections only** — Desktop clients connect outbound over authenticated WSS with no open inbound ports; the Server invokes only declared device capabilities.
- **Per-(Agent, Device) permissions** — Configure `read`, `act`, or `control` tiers independently; outbound email, destructive commands, and foreground computer control require payload-bound confirmation.
- **Read-only monitoring** — The Monitor Bot is locked read-only across four independent layers; mail connectors never alter unread flags.
- **Privacy &amp; encryption** — `sealed/` is excluded from agents, search, and digests; OAuth tokens, app passwords, and MCP credentials are encrypted at rest with AES-256-GCM.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/architecture-dark.svg">
    <img src="docs/assets/readme/architecture-light.svg" alt="AnywhereAI architecture: external sources, 24/7 Server with Chief and Project Bots, multi-device Desktop Clients hosting work agents, and Mobile Clients" width="100%" />
  </picture>
</p>

See [Architecture &amp; Security →](docs/guide/architecture.md) for details.

---

## Documentation

| Guide | Topics |
| --- | --- |
| **[Getting Started &amp; Self-Hosting](docs/guide/getting-started.md)** | Deployment, multi-device pairing, upgrades, starter packs |
| **[Core Features](docs/guide/features.md)** | Today workbench, Chief &amp; Project Bots, Inbox review, LiveDoc, Calendar |
| **[Information Sources](docs/guide/sources.md)** | Cloud connectors, read-only Monitor Bot, L1–L3 autonomy |
| **[Custom Information Sources](docs/guide/custom-sources.md)** | `POST /api/v1/ingest/push`, folder bridge, custom chats, shared Markdown skills |
| **[Agents &amp; Devices](docs/guide/agents-and-devices.md)** | Supported agents, ACP compatibility, multi-device &amp; SSH, Inspector |
| **[Markdown Vault](docs/guide/documents.md)** | 5-layer validation, `AGENTS.md` guides, 3-way merge, Obsidian import |
| **[Architecture &amp; Security](docs/guide/architecture.md)** | Topology, `commit()` pipeline, approval boundaries |
| **[Debugging &amp; DevTools](docs/guide/debugging-and-devtools.md)** | Built-in DevTools, sanitized logs, one-click Agent diagnostics, CDP |
| **[Desktop &amp; Mobile Builds](BUILD.md)** | Electron packaging, macOS notarization, native mobile builds *(in Chinese)* |
| **[Mobile App](mobile/README.md)** | Android APK, iOS native build, QR pairing |
| **[CLI Bridges](bridges/README.md)** | Standalone `folder-bridge.mjs` and `source-feed.mjs` *(in Chinese)* |

---

## Contributing

Bug reports, workflow ideas, and PRs are welcome — open a **[GitHub Issue](https://github.com/Fanzy27/AnywhereAI/issues)** (see **[Debugging &amp; DevTools](docs/guide/debugging-and-devtools.md)** for sanitized diagnostics), read **[CONTRIBUTING.md](CONTRIBUTING.md)** for development setup and PR rules, and use **[SECURITY.md](SECURITY.md)** to report vulnerabilities privately.

### Community

- **Discord**: [Join Discord](https://discord.gg/K8H5nMB7Vq)
- **Feishu / 飞书群**: [Join Feishu Group](https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=021tb9cf-567f-49c0-894f-10ft1lheeuq2)
- **WeChat / 微信群**: Scan below and add with note `AnywhereAI`

<p>
  <img src="docs/assets/readme/wechat-community-qr.png" alt="WeChat QR code — add on WeChat with note AnywhereAI to join the community group" width="160" />
</p>

---

## License &amp; Acknowledgments

Built with inspiration from **Orca**, **DeepSeek Harness (DSH)**, **DS-Bot**, **Agents Anywhere**, and **OAR** — see [NOTICE](NOTICE) for full attributions. Licensed under the **[Apache License 2.0](LICENSE)**.
