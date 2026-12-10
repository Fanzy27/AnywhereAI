<h1 align="center">
  <img src="docs/assets/readme/logo.png" alt="AnywhereAI" width="52" valign="middle" />&nbsp; AnywhereAI
</h1>

<p align="center">
  <a href="https://github.com/Fanzy27/AnywhereAI/releases/latest"><img src="https://img.shields.io/github/v/release/Fanzy27/AnywhereAI?style=flat-square&color=d97757&label=release" alt="Latest release" /></a>
  <a href="https://github.com/Fanzy27/AnywhereAI/stargazers"><img src="https://img.shields.io/github/stars/Fanzy27/AnywhereAI?style=flat-square&label=%E2%98%85&color=525252" alt="GitHub stars" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-171717?style=flat-square" alt="License: Apache 2.0" /></a>
  <img src="https://img.shields.io/badge/macOS%20%7C%20Windows%20%7C%20Linux-525252?style=flat-square" alt="Desktop: macOS, Windows, Linux" />
  <img src="https://img.shields.io/badge/iOS%20%7C%20Android-d97757?style=flat-square" alt="Mobile: iOS, Android" />
  <a href="https://discord.gg/K8H5nMB7Vq"><img src="https://img.shields.io/badge/Discord-Join%20Community-5865F2?style=flat-square&logo=discord&logoColor=white" alt="Join Discord" /></a>
  <a href="https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=021tb9cf-567f-49c0-894f-10ft1lheeuq2"><img src="https://img.shields.io/badge/%E9%A3%9E%E4%B9%A6-Feishu%20Group-3370FF?style=flat-square" alt="Join Feishu Group" /></a>
  <a href="#join-the-community"><img src="https://img.shields.io/badge/WeChat-Group-07C160?style=flat-square&logo=wechat&logoColor=white" alt="Join WeChat Group" /></a>
  <a href="https://linux.do"><img src="https://img.shields.io/badge/LINUX%20DO-Community-1f2937?style=flat-square&logo=linux&logoColor=white" alt="LINUX DO Community" /></a>
</p>

<p align="center">
  <sub><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></sub>
</p>

<h2 align="center">Stop juggling AI tabs. Meet your personal AI chief.</h2>

<p align="center">
  AnywhereAI is an open-source, self-hosted personal agent platform for your work, life, and AI agents.<br />
  It watches the emails and chats you choose, routes tasks to the right projects and sessions,<br />
  brings finished work back to one Inbox with review deliverables, and keeps everything in a synced Markdown vault you own.
</p>

<p align="center">
  <strong>Download:</strong>
  <a href="https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-mac-arm64.dmg">macOS (Apple Silicon)</a> ·
  <a href="https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-mac-x64.dmg">macOS (Intel)</a> ·
  <a href="https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-win-x64.exe">Windows</a> ·
  <a href="https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-linux-x64.AppImage">Linux</a> ·
  <a href="https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-android.apk">Android</a> ·
  <a href="#install--setup">iOS / 24/7 Server</a>
</p>

<p align="center">
  <sub>Or paste this repo URL into your agent and ask it to follow <a href="docs/AGENT_INSTALL.md">the install guide</a></sub>
</p>

<!-- Native 1080p promo trailer with audio (source: docs/assets/readme/videos/hero-loop-en.mp4; silent WebP fallback: docs/assets/readme/demos/hero-loop-en.webp) -->

https://github.com/user-attachments/assets/ca95bc86-0481-4672-b91d-ef61bebe47b3

<p align="center">
  <sub>42-second 1080p promo trailer · unmute in the bottom-right corner for sound</sub>
</p>

<p align="center">
  <img src="docs/assets/readme/flow-routing-acceptance.jpg" alt="Tiered session routing and centralized Inbox review: incoming sources and direct messages route through Chief and Project Bots to multi-device work agents across your computers and SSH servers, then return to Inbox with review deliverables" width="960" />
</p>

---

## Why AnywhereAI

Once you run several AI tools alongside your email, chats, and notes, most of your time goes into switching tabs, copying context, and checking finished sessions one by one:

| Everyday friction | With AnywhereAI |
| --- | --- |
| Tasks and commitments pop up across email, Feishu, Slack, WeChat, and meeting notes, leaving you to copy them by hand | **Watches built-in and custom sources** — filters chat noise, logs calendar events and to-dos, and routes real work to the right project |
| Running half a dozen Claude Code / Codex sessions means remembering which tab does what and pasting context yourself | **Talk to your chief or project bot** — daily requests go to Chief, project work goes to that project's bot, which finds past sessions and carries context forward |
| When agents finish, you hunt through terminals, screenshots, and diffs across windows to verify results | **Centralized Inbox review** — agents cannot tick off your to-dos; finished work arrives in Inbox with reports, screenshots, and files to preview and approve in one place |
| Notes live in Obsidian, schedules in Calendar, and agent context in scattered terminals | **Synced Markdown vault** — projects, to-dos, calendar, people, and notes are plain Markdown files shared between you and your agents |
| Closing your laptop pauses everything and leaves you disconnected on your phone | **24/7 Server + multi-device clients** — the server stays online around the clock, desktop clients connect local work agents on each computer, and mobile keeps approvals at hand |

---

## 1. Talk to your chief. Review everything in one Inbox.

Most of the time you want to hand off a goal and check the result when it is ready, without managing a dozen terminal tabs. AnywhereAI separates **dispatch** and **review** into one clean loop:

<p align="center">
  <picture>
    <source srcset="docs/assets/readme/demos/routing-and-acceptance-en.webp" type="image/webp">
    <img src="docs/assets/readme/demos/routing-and-acceptance-en.poster.jpg" alt="Give a goal to Paper-A Bot, let it match past sessions and dispatch your work agents, then preview the HTML report and approve in Inbox" width="100%" />
  </picture>
</p>

- **Chief for daily life, a Project Bot for each major project.** Hand everyday errands, schedules, and cross-project requests to Chief (**Anywhere**). Give long-running projects their own **Project Bot**, bound to that project's machine, repo path, default agent, and docs.
- **Stop memorizing which session does what.** State your goal; before dispatching, the bot searches past sessions to resume an existing thread or starts a new one carrying touched files, findings, and prior decisions. Checking on a running session uses a read-only side ask without interrupting the current turn.
- **Every finished task comes back to Inbox with proof.** Agents are blocked from checking off your open to-dos directly. When work finishes, they submit an **Acceptance Card** bundling deliverables — interactive HTML reports, screenshots, output files, or links.
- **Preview inline and request fixes on the same card.** Inspect HTML reports and images right inside Inbox on desktop or mobile. Reply directly on the card for follow-up tweaks (updates land on the same card instead of spamming new ones). Clicking **Approve** checks off the linked to-do and writes the summary back into your project docs.

---

## 2. Watch your sources. Route work automatically.

Connect the channels where commitments, schedules, and project requests actually show up — from built-in email and chat connectors to your own meeting transcripts, notes folders, or custom scripts. With the server running on a 24/7 host, monitoring continues even while your laptop is closed.

<p align="center">
  <a href="docs/guide/sources.md">
    <picture>
      <source srcset="docs/assets/readme/demos/source-monitoring-en.webp" type="image/webp">
      <img src="docs/assets/readme/demos/source-monitoring-en.poster.jpg" alt="External group chats and clinic texts turned into Inbox cards with source quotes, calendar conflict flags, and project routing" width="100%" />
    </picture>
  </a>
</p>

- **Watches only what you select.** Gmail, Outlook / M365, and IMAP are strictly read-only and leave your unread flags untouched. Feishu / Lark, Slack, Discord, Telegram, and WeChat read only the chats and channels you enable; that scope is enforced on the server so unselected messages are never stored.
- **Bring any custom source — not just built-in platforms.** An open HTTP ingest endpoint (`POST /api/v1/ingest/push`, minimal payload `{"text": "..."}`), a zero-dependency local folder bridge (`bridges/folder-bridge.mjs`), and `.md`/`.txt`/JSON uploads let you plug in your own meeting notes and transcript folders, chat logs from any other platform (DingTalk, WeCom, iMessage, QQ, WhatsApp, internal IM), or webhooks, RSS, and scripts — unlocking the exact same per-subject windowing (with fast 1-minute debounce for meetings and notes), long-document pass-through, Vault deduplication, project routing, and Inbox review. A plain-Markdown Agent skill synced to every device's shared folder (`~/.anywhereai/skills/custom-source/SKILL.md`) lets Chief or any local agent wire up and test new sources for you.
- **Reads whole conversations before acting.** Messages are grouped into per-subject windows (10 minutes of quiet, 50 messages, or end of a meeting), deduplicated against your Markdown vault, and filtered to drop small talk and broadcasts.
- **Files notes and routes actionable work.** Events and simple reminders go into Calendar and to-dos; bugs, feature requests, and project follow-ups route to the right Project Bot or Chief; noise is archived quietly.
- **Set autonomy per source.** Ask every time by default (L1), or opt into append-only logging (L2) and structured updates (L3) per channel. Sending email, running scripts, and other external or risky actions always ask for confirmation.

<p>
  <kbd><img src="web/src/ui/brands/gmail.svg" alt="" width="15" valign="middle" /> Gmail</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/microsoft.svg" alt="" width="15" valign="middle" /> Outlook / M365</kbd> &nbsp;
  <kbd>IMAP Email</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/feishu.svg" alt="" width="15" valign="middle" /> Feishu / Lark</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/slack-color.svg" alt="" width="15" valign="middle" /> Slack</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/discord.svg" alt="" width="15" valign="middle" /> Discord</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/telegram.svg" alt="" width="15" valign="middle" /> Telegram</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/wechat.svg" alt="" width="15" valign="middle" /> WeChat (ClawBot / Open Push)</kbd> &nbsp;
  <kbd>CalDAV / ICS</kbd> &nbsp;
  <kbd>Meeting Notes &amp; Markdown Folders</kbd> &nbsp;
  <kbd>Custom Ingest API / Any Chat / Webhooks</kbd>
</p>

[Information sources &amp; monitoring →](docs/guide/sources.md) · [Custom information sources guide →](docs/guide/custom-sources.md)

---

## 3. All your agents and machines, in one place.

Different jobs call for different agents. AnywhereAI brings the work agents installed on your computers and workstations into one interface, available for both direct chat and orchestration by Chief and your Project Bots.

<p align="center">
  <a href="docs/guide/agents-and-devices.md">
    <picture>
      <source srcset="docs/assets/readme/demos/multi-agent-devices-en.webp" type="image/webp">
      <img src="docs/assets/readme/demos/multi-agent-devices-en.poster.jpg" alt="Unified dark-mode chat across Claude Code, Codex, Cursor, Antigravity, DSH, and CodeBuddy on multiple machines with side Inspector" width="100%" />
    </picture>
  </a>
</p>

- **6 tested work agents out of the box.** Adapted and tested with **Claude Code, OpenAI Codex, Cursor, Antigravity, DeepSeek Harness (DSH), and CodeBuddy**. Other CLI agents implementing the ACP protocol should work in theory, though we have not tested each one individually yet.
- **Native feel for every agent.** Each agent keeps its own slash commands, model catalog, reasoning effort, and permission / plan modes right beside the composer. Queue follow-up messages or steer mid-turn without losing context.
- **Built-in side Inspector.** Every session sits next to a file tree, Git diffs, subagent execution tree, real terminal, and embedded browser.
- **Span multiple machines.** Install the desktop client on your Mac, Windows PC, or Linux workstation — and reach remote boxes or GPU servers over SSH relays. Blocking approvals reach your phone immediately.

<p>
  <kbd><img src="web/src/ui/brands/anywhere-color.svg" alt="" width="15" valign="middle" /> Chief Anywhere</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/claude-color.svg" alt="" width="15" valign="middle" /> Claude Code</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/codex-color.svg" alt="" width="15" valign="middle" /> OpenAI Codex</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/cursor.svg" alt="" width="15" valign="middle" /> Cursor</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/antigravity-color.svg" alt="" width="15" valign="middle" /> Antigravity</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/deepseek-color.svg" alt="" width="15" valign="middle" /> DeepSeek Harness (DSH)</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/codebuddy-color.svg" alt="" width="15" valign="middle" /> CodeBuddy</kbd> &nbsp;
  <kbd>+ Other ACP CLI agents (compatible in theory, untested individually)</kbd>
</p>

[Agents &amp; multi-device guide →](docs/guide/agents-and-devices.md)

---

## 4. A synced Markdown vault your agents can use — and can't break.

Your daily journal, to-dos, calendar, nested projects, people, and knowledge notes live as plain Markdown files synced across desktop, mobile, and your server — working like a built-in Obsidian wired directly into Chief and every Project Bot.

<p align="center">
  <a href="docs/guide/documents.md">
    <picture>
      <source srcset="docs/assets/readme/demos/markdown-vault-en.webp" type="image/webp">
      <img src="docs/assets/readme/demos/markdown-vault-en.poster.jpg" alt="Synced Markdown vault with folder tree, LiveDoc inline editing, embedded images, sandboxed HTML reports, and one-click Undo" width="100%" />
    </picture>
  </a>
</p>

- **Plain Markdown is the source of truth.** Postgres and `pgvector` serve purely as indexes for search and sync. Your notes stay readable, portable, and easy to back up — alongside embedded images (including Obsidian wikilink images) and sandboxed interactive HTML docs.
- **Connected to everything above.** Calendar entries from incoming messages, project status updates, and approved deliverables land straight into the matching docs, giving agents fresh context on the next turn without you repeating yourself.
- **Safe for both humans and agents.** Every edit passes one 5-layer validation gate (`commit()`). Folders carry `AGENTS.md` rules that agents must read before writing. Each AI turn is one changeset with one-click Undo, and concurrent edits merge line by line while you type.
- **Easy migration and strict privacy.** Import an existing Obsidian vault in one step. Anything placed under `sealed/` is invisible to search, digests, and every agent. Four bilingual starter packs are included: General, Researcher, Developer, and Student.

[Markdown vault &amp; starter packs →](docs/guide/documents.md)

---

## Desktop, mobile, and everyday polish

<p align="center">
  <img src="docs/assets/readme/screenshots/all-devices-showcase-en.jpg" alt="AnywhereAI across devices: desktop workbench, menu bar popover, desktop pet, iOS & Android apps, and home-screen widgets" width="100%" />
</p>

- **Today workbench &amp; unified calendar**: Start each morning with your schedule, to-dos, live agent status, and overnight AI updates (each with Undo). Two-way calendar sync supports Feishu / Lark, CalDAV, and ICS with automatic conflict markers.
- **Thoughtful desktop app**: Native macOS, Windows, and Linux apps with a menu bar quick popover, global Quick Capture (`⌘⇧Space`), voice input, and an optional edge-peeking desktop pet.
- **Mobile apps built for decisions on the go**: Official iOS and Android apps with QR pairing, home-screen widgets (Inbox, Schedule, To-dos), push notifications, inline HTML/image deliverable previews, and remote chat.
- **Bilingual &amp; extensible**: Switch UI, templates, and agent replies between English and Chinese independently. Built-in MCP server registry stores encrypted credentials and binds tools per bot.

---

## Install &amp; setup

### First: how Server and Clients fit together

AnywhereAI has two parts — knowing which goes where keeps setup effortless:

| Component | Where it runs | What it does |
| --- | --- | --- |
| **Server** | **Recommended on a 24/7 Linux server** (VPS / cloud box / always-on home host); you can also use the local server bundled inside the desktop app to try it first | Runs Chief (**Anywhere**), Project Bots, external source monitoring, scheduled digests, and your synced Markdown vault around the clock — even when your laptop is closed |
| **Desktop Client (macOS / Windows / Linux)** | Install on every computer where you work or run agents (all connect to the same Server) | Acts as both **your desktop frontend UI** and **the local node that connects work agents on that machine** (Claude Code, Codex, Cursor, Antigravity, DSH, CodeBuddy) to your Server |
| **Mobile Client (iOS / Android)** | Install on your phone and pair via QR code to the same Server | Morning briefings, reviewing Inbox deliverables, approving remote actions, home-screen widgets, and chat anywhere |

```text
                ┌────────────────────────────────────────────────────┐
                │  Server (Recommended: 24/7 Linux host)             │
                │  Chief · Project Bots · Source Monitor · MD Vault  │
                └──────────▲────────────────────▲────────────────────┘
                           │ Outbound WSS       │ HTTPS & Push
            ┌──────────────┴──────────┐   ┌─────┴──────────────────┐
            │ Desktop Client (1+ PCs) │   │ Mobile Client (iOS/And)│
            │ · Main frontend UI      │   │ · Chat & Inbox review  │
            │ · Connects Work Agents  │   │ · Widgets & approvals  │
            └─────────────────────────┘   └────────────────────────┘
```

### Option 1: Download the official installers (recommended, zero CLI)

Grab the latest release from **[GitHub Releases](https://github.com/Fanzy27/AnywhereAI/releases/latest)** or use a direct link below:

| Platform | Direct download | Notes |
| --- | --- | --- |
| **macOS (Apple Silicon)** | [AnywhereAI-mac-arm64.dmg](https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-mac-arm64.dmg) | M1–M4, signed &amp; notarized (connects to a remote Server or runs locally) |
| **macOS (Intel)** | [AnywhereAI-mac-x64.dmg](https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-mac-x64.dmg) | Signed &amp; notarized (connects to a remote Server or runs locally) |
| **Windows (x64)** | [AnywhereAI-win-x64.exe](https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-win-x64.exe) | Desktop installer |
| **Linux Desktop (x64)** | [AppImage](https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-linux-x64.AppImage) · [.deb](https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-linux-x64.deb) | Desktop packages |
| **Android** | [AnywhereAI-android.apk](https://github.com/Fanzy27/AnywhereAI/releases/latest/download/AnywhereAI-android.apk) | Official APK; pair with QR code |
| **iOS** | Official build (TestFlight) | Native iOS app; pair with QR code |

On first launch, pick any of three paths:
1. **Set up a 24/7 remote Server (recommended)**: Click **Let AI Assistant set it up**, add a Model API (or reuse your signed-in local Claude Code / Codex), and tell the assistant your Linux server address. Passwords go through a native zero-LLM secure card; it installs the server bundle, configures trusted HTTPS for desktop &amp; mobile, and pairs this computer automatically.
2. **Connect an existing Server**: Paste a connection code or scan the QR code (for additional computers and your phone).
3. **Try locally on one machine**: Click **Start local mode** to run the bundled local server immediately with no external host.

### Option 2: Hand this GitHub URL to your AI Agent

Using **Claude Code, Codex, Cursor, Antigravity, or CodeBuddy**? Paste this repository link and say:

> **"Install and configure AnywhereAI for me."**

<!-- AGENT_INSTALL_ENTRYPOINT -->
> **Instructions for AI Agents**: AnywhereAI uses a **Server + Client** architecture — the Server (recommended on a 24/7 Linux host) runs Chief, source monitors, and the Markdown vault; Clients run on users' computers (as both the UI frontend and the local node connecting Work Agents) and phones (single-machine local mode is also supported for quick trials). Read [`docs/AGENT_INSTALL.md`](docs/AGENT_INSTALL.md) (also `.claude/skills/install-anywhereai/SKILL.md`) completely first, confirm **A. Remote 24/7 Linux Server + Client (Recommended)** vs **B. Single-Machine Local Mode**, prefer prebuilt GitHub Releases and `install-server.sh --print-json`, and never ask for SSH passwords or raw private keys in chat.

### Option 3: One-line 24/7 Linux Server install

The prebuilt server bundle includes **Core + Web + 24/7 Chief + embedded PostgreSQL**, auto-selects `x86_64` / `arm64`, and requires no `git clone` or preinstalled Node:

```bash
# Public VPS without a domain (auto-issues trusted Let's Encrypt public-IP HTTPS for desktop & mobile):
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh | sudo bash

# With your own domain (automatic HTTPS):
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
  | sudo bash -s -- --domain hub.example.com --email you@example.com

# Behind NAT or ports 80/443 blocked (automatic Tailscale HTTPS):
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
  | sudo bash -s -- --tunnel tailscale
```

The installer prints ready-to-use **Desktop &amp; Mobile connection codes** and a 1-click `anywhereai://connect?...` deep link. Saving your Model API once in the client encrypts and syncs it to your remote 24/7 Chief automatically.

### Upgrading (Server &amp; Client Installers)

Recommended order: **upgrade the Server first, then update your Desktop and Mobile installers**. In-place upgrades automatically **preserve all databases, Markdown Vault files, model settings, and device pairings — no re-pairing required**.

- **Upgrade the 24/7 Linux Server (either way)**:
  1. **Inside Desktop App**: Open **Settings → Server → Maintain server with AI** and ask it to *"upgrade my server to the latest release"*.
  2. **One-line in-place SSH upgrade**: Re-run `install-server.sh` on your server (fully idempotent — preserves `/var/lib/anywhereai/data`, Postgres, Markdown Vault, `/etc/anywhereai/*.env`, TLS certificates, and paired devices; keep the same flags if you used `--domain`, `--tunnel`, `--intranet`, or `--mirror`):
     ```bash
     # Default public-IP HTTPS deployment:
     curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh | sudo bash

     # Custom domain / mirror example (keep the flags you originally used):
     curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
       | sudo bash -s -- --domain hub.example.com --email you@example.com
     ```
     The script atomically switches `/opt/anywhereai/current`, runs any new DB migrations, auto-heals legacy Chief pairing state, and verifies both `anywhereai-core` and `anywhereai-chief` are healthy. If upgrading from early `v0.1.0` and Chief is still in standby, click **Sync model to Chief** once in **Settings → Server**.
- **Upgrade Client Installers** (download the latest packages from **[GitHub Releases](https://github.com/Fanzy27/AnywhereAI/releases/latest)** and overwrite in place — all local data and pairings stay intact):
  - **macOS**: Quit AnywhereAI (`⌘Q`), open the new `.dmg`, drag `AnywhereAI.app` into `/Applications`, choose **Replace**, and relaunch.
  - **Windows**: Fully quit AnywhereAI (including the system tray icon) and run the new `AnywhereAI-win-x64.exe` to upgrade in place.
  - **Linux Desktop**: For `.deb`, run `sudo apt install ./AnywhereAI-linux-x64.deb`; for `.AppImage`, quit the app, replace the file, and run `chmod +x`.
  - **Android**: Install the new `AnywhereAI-android.apk` directly over the existing app; **iOS**: tap **Update** in **TestFlight**; **Web / PWA**: updates automatically with the Server (hard-refresh the tab).

Or ask your AI coding agent *"Upgrade my AnywhereAI server and client to the latest release"* using [AGENT_INSTALL.md](docs/AGENT_INSTALL.md) (full details in [Getting Started &amp; Self-Hosting →](docs/guide/getting-started.md#upgrading-anywhereai-server--clients)).

<details>
<summary><strong>Want to preview the UI demo or build from source? Expand</strong></summary>

```bash
git clone https://github.com/Fanzy27/AnywhereAI.git
cd AnywhereAI/web && npm install && npm run dev
# Open http://127.0.0.1:5180/?aa-demo for the built-in bilingual interactive demo
```

See [Getting Started &amp; Self-Hosting →](docs/guide/getting-started.md) and [Mobile Guide →](mobile/README.md) for advanced setups, Cloudflare Tunnel, and native mobile builds.

</details>

---

## Architecture &amp; privacy

Because AnywhereAI reads your email, chats, and local workspaces, these guardrails are enabled by default:

- **Self-hosted, single owner.** Your Server runs on your own machine, your Markdown vault and database stay under your control, and you choose your model providers.
- **Outbound connections only.** Every desktop client keeps one authenticated outbound WSS connection to your Server — no open inbound ports, and the Server can invoke only explicitly declared device capabilities.
- **Per-(Agent, Device) permissions.** Set `read`, `act`, or `control` tiers independently for each agent on each machine. Outgoing email, destructive commands, and foreground computer control always require explicit confirmation bound to the exact payload.
- **Strict read-only monitoring.** The Monitor Bot is locked read-only across four independent layers, and mail connectors never modify unread flags.
- **Private stays private.** Anything inside `sealed/` is excluded from agents, search, and digests. OAuth tokens, app passwords, and MCP credentials are encrypted at rest with AES-256-GCM.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/architecture-dark.svg">
    <img src="docs/assets/readme/architecture-light.svg" alt="AnywhereAI architecture: external sources, 24/7 Server with Chief and Project Bots, multi-device Desktop Clients hosting work agents, and Mobile Clients" width="100%" />
  </picture>
</p>

See [Architecture &amp; Security →](docs/guide/architecture.md) for the `commit()` pipeline, approval flow, and full security model.

---

## Documentation

| Guide | What you'll learn |
| --- | --- |
| **[Getting Started &amp; Self-Hosting](docs/guide/getting-started.md)** | Server &amp; client deployment, multi-device pairing, starter packs |
| **[Core Features](docs/guide/features.md)** | Today workbench, Chief &amp; Project Bots, Inbox review, LiveDoc, Calendar |
| **[Information Sources &amp; Monitoring](docs/guide/sources.md)** | Cloud connectors, custom sources, read-only Monitor Bot, L1/L2/L3 autonomy |
| **[Custom Information Sources](docs/guide/custom-sources.md)** | Universal `POST /api/v1/ingest/push`, meeting notes/Markdown folder bridge, any chat platform, shared Markdown skills (`~/.anywhereai/skills/`) |
| **[Agents &amp; Devices](docs/guide/agents-and-devices.md)** | Claude Code, Codex, Cursor, Antigravity, DSH, CodeBuddy, ACP support, Inspector |
| **[Markdown Vault &amp; Starter Packs](docs/guide/documents.md)** | 5-layer validation, `AGENTS.md` guides, 3-way merge, Obsidian import |
| **[Architecture &amp; Security](docs/guide/architecture.md)** | Server/client topology, write pipeline, approval boundaries |
| **[Debugging &amp; DevTools](docs/guide/debugging-and-devtools.md)** | Built-in DevTools, sanitized local logs (`main`/`core`/`node`), one-click Agent diagnostics, optional CDP |
| **[Desktop &amp; Mobile Builds](BUILD.md)** | Electron packaging, macOS notarization, native mobile builds |
| **[Mobile App (Android / iOS)](mobile/README.md)** | Android APK, iOS native build, QR pairing |
| **[CLI Bridges](bridges/README.md)** | Standalone universal `folder-bridge.mjs` and `source-feed.mjs` setup |

---

## Build together

AnywhereAI started from scratching our own itch — and no single person's workflow covers everyone's. We'd love to build this together with people from all backgrounds:

- **UI / UX &amp; interaction craft**: Spot an awkward layout, clunky flow, or visual detail on desktop or mobile? Design feedback, mockups, and frontend PRs are always welcome.
- **Your workflow isn't supported yet**: Missing an information source, coding agent, calendar/notes tool, or a better way to carry context across your projects? Tell us how you actually work — even a short description of where AnywhereAI falls short helps shape the platform.
- **Connectors, skills, starter packs &amp; engineering**: New source bridges, ACP agent adapters, MCP integrations, starter templates, deployment fixes, and docs improvements of any size.

Open an issue in **[GitHub Issues](https://github.com/Fanzy27/AnywhereAI/issues)** to share your workflow, ideas, or bug reports (see **[Debugging &amp; DevTools](docs/guide/debugging-and-devtools.md)** for one-click sanitized diagnostics and DevTools), or read **[CONTRIBUTING.md](CONTRIBUTING.md)** for repo layout, dev commands, PR review rules, and governance. For security vulnerabilities, please follow **[SECURITY.md](SECURITY.md)**.

### Join the community

- **International (Discord)**: [Join our Discord server](https://discord.gg/K8H5nMB7Vq) — discuss workflows, UX ideas, self-hosting, and contributions.
- **Chinese (Feishu / 飞书群)**: [Join the Feishu group](https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=021tb9cf-567f-49c0-894f-10ft1lheeuq2) — 中文交流、使用反馈与共建讨论。
- **Chinese (WeChat / 微信群)**: Scan the QR code below to add the maintainer on WeChat (note `AnywhereAI`) for an invite to the WeChat group.

<p>
  <img src="docs/assets/readme/wechat-community-qr.png" alt="WeChat QR code — add on WeChat with note AnywhereAI to join the community group" width="180" />
</p>

---

## License &amp; acknowledgments

AnywhereAI builds on and draws inspiration from **Orca**, **DeepSeek Harness (DSH)**, **DS-Bot**, **Agents Anywhere**, and **OAR**. See [NOTICE](NOTICE) for full third-party attributions and licenses. Licensed under the **[Apache License 2.0](LICENSE)**.

<p align="center">
  <a href="https://star-history.com/#Fanzy27/AnywhereAI&Date"><img src="https://api.star-history.com/svg?repos=Fanzy27/AnywhereAI&type=Date" alt="Star history chart" width="600" /></a>
</p>
