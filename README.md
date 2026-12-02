<h1 align="center">
  <img src="docs/assets/readme/logo.png" alt="AnywhereAI" width="56" valign="middle" />&nbsp; AnywhereAI
</h1>

<p align="center">
  <a href="https://github.com/Fanzy27/AnywhereAI/stargazers"><img src="https://img.shields.io/github/stars/Fanzy27/AnywhereAI?style=flat-square&label=%E2%98%85&color=d97757" alt="GitHub stars" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-171717?style=flat-square" alt="License: Apache 2.0" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D24.9-266b44?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 24.9" />
  <img src="https://img.shields.io/badge/macOS%20%7C%20Windows%20%7C%20Linux-525252?style=flat-square" alt="Desktop: macOS, Windows, Linux" />
  <img src="https://img.shields.io/badge/iOS%20%7C%20Android%20%7C%20PWA-d97757?style=flat-square" alt="Mobile: iOS, Android, PWA" />
</p>

<p align="center">
  <sub><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></sub>
</p>

<h2 align="center">Your AI chief of staff, for work and life.</h2>

<p align="center">
  AnywhereAI watches the inboxes and chats you choose, turns what matters into to-dos, events and proposals,<br />
  hands the work to agents on your own machines, and writes every result into Markdown docs you own.<br />
  Open source and self-hosted. It interrupts you only when a decision is really yours.
</p>

<h3 align="center">
  <a href="#quick-start"><ins>One-click install</ins></a> &nbsp;·&nbsp;
  <a href="docs/AGENT_INSTALL.md"><ins>Install via AI Agent</ins></a> &nbsp;·&nbsp;
  <a href="docs/guide/getting-started.md"><ins>Self-host guide</ins></a> &nbsp;·&nbsp;
  <a href="#documentation"><ins>Docs →</ins></a>
</h3>

<!-- A narrated promo video can go right below this as a bare github.com/user-attachments/assets/… URL on its own line (≤ 10 MB, H.264).
     docs/assets/readme/videos/hero-loop-en.mp4 is a ready H.264 cut of this loop. -->
<p align="center">
  <picture><source srcset="docs/assets/readme/demos/hero-loop-en.webp" type="image/webp"><img src="docs/assets/readme/demos/hero-loop-en.poster.jpg" alt="The AnywhereAI loop in 20 seconds: a clinic text becomes an Inbox card, approving it puts the visit on the calendar, Chief hands an experiment to Claude Code on a Mac, you approve the GPU run, and the result is logged in the project doc" width="960" /></picture>
</p>

## How it works

<table>
<tr>
<td width="33%" valign="top">

**1 · [Listen](#sources-in-tasks-out)**

Cloud connectors watch the email, chats and calendars you pick, 24/7, even while your laptop is closed.

</td>
<td width="33%" valign="top">

**2 · [Decide](#one-super-agent-all-your-personal-agents)**

A read-only Monitor Bot turns conversations into to-dos, events and notes. Real work goes to **Chief**, your Super Agent, which does it or drafts a proposal for you to approve.

</td>
<td width="33%" valign="top">

**3 · [Act & record](#docs-your-agents-can-use-and-cant-break)**

Chief dispatches Claude Code, Codex and 30+ other agents on your own devices. Results land in your Markdown Vault through one validated write path, each with Undo.

</td>
</tr>
</table>

What your agents finish is written back to your docs, so the next round starts from what the last one left behind.

---

## Sources in, tasks out

**Information-source monitoring that collects tasks and gets them done.** Connect the channels where commitments actually show up. AnywhereAI reads whole conversations, picks out what you owe and what is owed to you, and routes each item to the right place.

<p align="center">
  <a href="docs/guide/sources.md"><picture><source srcset="docs/assets/readme/demos/source-monitoring-en.webp" type="image/webp"><img src="docs/assets/readme/demos/source-monitoring-en.poster.jpg" alt="Inbox cards extracted from chats, email and SMS; a clinic text quoted as the source, approved onto the calendar with Undo, and a time conflict flagged" width="100%" /></picture></a>
</p>

- **Watches only what you select.** Gmail, Outlook / M365 and IMAP are read-only. Feishu / Lark, Slack, Discord, Telegram and WeChat are limited to the chats and channels you enable, and that scope is enforced on the server, so unselected messages are never stored.
- **Reads conversations, not single messages.** Messages are grouped into windows (10 minutes of quiet, 50 messages, or the end of a meeting) before anything is extracted.
- **Sorts every window three ways.** A sandboxed, read-only Monitor Bot files to-dos, events and notes into your docs, escalates real work to Chief, and quietly archives the noise.
- **You set the autonomy, per source.** L1 asks every time (the default). L2 applies append-only changes on its own. L3 applies structured edits if you opt in. Sending email, running scripts and other external effects always ask.
- **One calm Inbox.** Each card states who runs it, what it edits, whether it sends anything outside and whether it can be undone. Triage in batches or with `j` `k` `x` `a`.

<p>
  <kbd><img src="web/src/ui/brands/gmail.svg" alt="" width="15" valign="middle" /> Gmail</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/microsoft.svg" alt="" width="15" valign="middle" /> Outlook / M365</kbd> &nbsp;
  <kbd>IMAP Email</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/feishu.svg" alt="" width="15" valign="middle" /> Feishu / Lark</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/slack-color.svg" alt="" width="15" valign="middle" /> Slack</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/discord.svg" alt="" width="15" valign="middle" /> Discord</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/telegram.svg" alt="" width="15" valign="middle" /> Telegram</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/wechat.svg" alt="" width="15" valign="middle" /> WeChat (ClawBot / WeFlow)</kbd> &nbsp;
  <kbd>CalDAV / ICS</kbd> &nbsp;
  <kbd>CLI Bridges &amp; Webhooks</kbd>
</p>

[Information sources & monitoring →](docs/guide/sources.md)

---

## One Super Agent, all your personal agents

**Chief** is a Super Agent that lives on your server around the clock. Your **personal agents** are the ones working on your own machines: Claude Code, Codex, DeepSeek Harness and 28+ other CLI agents on your Mac, PC, Linux workstation or GPU box, plus Project Bots you assign to individual projects. Chief plans the work; your agents do it where your code and files already are.

<p align="center">
  <a href="docs/guide/agents-and-devices.md"><picture><source srcset="docs/assets/readme/demos/super-agent-chat.webp" type="image/webp"><img src="docs/assets/readme/demos/super-agent-chat.poster.jpg" alt="Chief orchestrating tasks across Claude Code on a MacBook Pro and an office PC, with adaptive slash commands" width="100%" /></picture></a>
</p>

- **Delegate a goal, not a prompt.** *"Reviewer 2 wants a small cross experiment. Have Claude Code on my Mac run it and log the result in Paper-A."* Chief reads the project docs, picks the agent and the device, sets done-criteria, watches progress and reports back.
- **Always clear which machine did what.** Messages Chief sends into another session are marked `Chief →`, and every device action leaves a receipt such as `On My MacBook Pro: Edited 2 files`.
- **Each agent stays native.** Its own slash commands, models, reasoning effort and permission / plan modes appear in one picker. Queue or steer follow-ups without interrupting a running turn.
- **Work continues when your laptop sleeps.** SSH relays run agents on Linux workstations, cloud VMs and GPU clusters.
- **Approve from anywhere.** A blocking request, such as a 40-minute GPU run, reaches your phone as a push notification and an Inbox card.

<p>
  <kbd><img src="web/src/ui/brands/anywhere-color.svg" alt="" width="15" valign="middle" /> Super Agent (Chief)</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/claude-color.svg" alt="" width="15" valign="middle" /> Claude Code (SDK / CLI)</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/codex-color.svg" alt="" width="15" valign="middle" /> OpenAI Codex</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/deepseek-color.svg" alt="" width="15" valign="middle" /> DeepSeek Harness (DSH)</kbd> &nbsp;
  <kbd><img src="web/src/ui/brands/google.svg" alt="" width="15" valign="middle" /> Gemini CLI</kbd> &nbsp;
  <kbd>Antigravity</kbd> &nbsp;
  <kbd>OpenCode</kbd> &nbsp;
  <kbd>Cursor Agent</kbd> &nbsp;
  <kbd>GitHub Copilot</kbd> &nbsp;
  <kbd>Grok</kbd> &nbsp;
  <kbd>Hermes Agent</kbd> &nbsp;
  <kbd>Oh My Pi</kbd> &nbsp;
  <kbd>Kimi CLI</kbd> &nbsp;
  <kbd>Qwen Code</kbd> &nbsp;
  <kbd>CodeBuddy</kbd> &nbsp;
  <kbd>Goose</kbd> &nbsp;
  <kbd>Cline</kbd> &nbsp;
  <kbd>Devin CLI</kbd> &nbsp;
  <kbd>Factory Droid</kbd> &nbsp;
  <kbd>Kiro CLI</kbd> &nbsp;
  <kbd>Kilo Code</kbd> &nbsp;
  <kbd>Augment Code</kbd> &nbsp;
  <kbd>MiMo Code</kbd> &nbsp;
  <kbd>Mistral Vibe</kbd> &nbsp;
  <kbd>Junie</kbd> &nbsp;
  <kbd>+ Any Custom ACP Agent</kbd>
</p>

[Agents & devices →](docs/guide/agents-and-devices.md)

---

## Docs your agents can use, and can't break

**A native document and life-management system built to work with agents.** Journal, projects, people, research, to-dos, calendar, even your Home layout are plain Markdown files. You, your agents and the app all edit the same text, through the same checks.

<p align="center">
  <a href="docs/guide/documents.md"><picture><source srcset="docs/assets/readme/demos/markdown-vault.webp" type="image/webp"><img src="docs/assets/readme/demos/markdown-vault.poster.jpg" alt="Markdown Vault with folder tree, LiveDoc inline editing, Info panel and AGENTS.md guides" width="100%" /></picture></a>
</p>

- **Markdown is the source of truth.** Postgres and `pgvector` are only indexes for search and sync. Your notes stay readable, portable and easy to back up.
- **Built-in modules are typed documents.** Calendar (`calendar/YYYY-MM.md`), to-dos, daily journals, projects with up to three levels of sub-projects, and people all follow schemas the platform understands.
- **Every write passes one gate.** Edits from LiveDoc, Chief, CLI agents, calendar sync and the monitor pipeline all go through `commit()` and its five validation layers. An invalid edit comes back as `{ code, line, expected, fix }` so the agent can correct itself.
- **Agents follow your rules.** Each folder can carry an `AGENTS.md` guide. Agents must read its current version before writing (`E_GUIDE_UNREAD`), and they can't tick off your own to-dos.
- **Every agent turn is one changeset**, with attribution and one-click Undo. LiveDoc merges concurrent agent edits line by line while you type.
- **Bring your notes, keep your secrets.** Import an Obsidian vault in one step. Anything under `sealed/` is invisible to agents and search. Start from one of four bilingual starter packs: General, Researcher, Developer or Student.

[Markdown Vault & starter packs →](docs/guide/documents.md)

---

## A day with AnywhereAI

| When | What happens | Uses |
| --- | --- | --- |
| **08:00** | You open **Today**: schedule, priority to-dos and what was settled overnight, each with Undo. | Docs |
| **10:20** | Your advisor writes in a Feishu group: *"send me the ablation results by Friday."* Once the thread goes quiet, a to-do with that due date is waiting in your Inbox. | Sources |
| **12:40** | On the subway, Claude Code on your Mac asks to start a 40-minute GPU run. You approve it on your phone. | Agents |
| **15:00** | You ask Chief to have Codex on your office PC fix the failing test in `paper-a`. Chief dispatches it, follows up, and logs the result in the project doc. | Agents · Docs |
| **18:30** | The clinic emails to confirm Thursday's dentist visit. A pending event appears on your calendar, flagged because it overlaps your gym session. | Sources · Docs |
| **Sunday** | The Weekly Digest lists everything AI settled across projects, people and journals, each entry with Undo. | Docs |

---

## More built in

<table>
<tr>
<td width="33%" valign="top">
  <a href="docs/guide/features.md#1-today-workbench-home"><picture><source srcset="docs/assets/readme/demos/today-workbench.webp" type="image/webp"><img src="docs/assets/readme/demos/today-workbench.poster.jpg" alt="Today Workbench opening a to-do detail sheet and the Cmd+K command palette" width="100%" /></picture></a><br />
  <sub><strong>Today Workbench &amp; <code>⌘K</code></strong>: schedule, to-dos with one-click agent launch, live agent status, global command palette</sub>
</td>
<td width="33%" valign="top">
  <a href="docs/guide/features.md#5-unified-calendar--two-way-sync"><picture><source srcset="docs/assets/readme/demos/calendar-console.webp" type="image/webp"><img src="docs/assets/readme/demos/calendar-console.poster.jpg" alt="Unified Calendar with pending AI events and conflict detection, then the Agent Console" width="100%" /></picture></a><br />
  <sub><strong>Calendar &amp; Agent Console</strong>: pending AI events with conflict checks, live agents and devices, Stop all</sub>
</td>
<td width="33%" valign="top">
  <a href="mobile/README.md"><picture><source srcset="docs/assets/readme/demos/mobile-companion.webp" type="image/webp"><img src="docs/assets/readme/demos/mobile-companion.poster.jpg" alt="Mobile app switching across Home, Inbox and Chief chat in light and dark themes" width="100%" /></picture></a><br />
  <sub><strong>Mobile companion</strong>: briefing, approvals and agent chat on iOS and Android, light and dark</sub>
</td>
</tr>
</table>

- **Unified calendar**: month, week, day and 3-day views; two-way sync with Feishu / Lark, CalDAV and ICS.
- **MCP server registry**: stdio, SSE and Streamable HTTP servers with encrypted credentials, OAuth flows and per-bot bindings.
- **Inspector**: file tree, git diffs, subagent trees, a real terminal and an embedded browser beside each session.
- **On every device**: Electron desktop for macOS, Windows and Linux with tray and global Quick Capture (`⌘⇧Space`); iOS and Android apps with QR pairing and local reminders; a PWA with Web Push, including iOS 16.4+.
- **Bilingual**: full English and Chinese UI, document templates and agent replies.

---

## Privacy & control

AnywhereAI reads your mail and chats, so these guardrails are on by default:

- **Self-hosted, single owner.** Your Hub runs on your own server, and your data stays in your Postgres and your Markdown Vault. Bring your own model providers.
- **Devices connect outbound only.** Each computer keeps one authenticated WSS connection to your Hub. There are no inbound ports, and the Hub can't push arbitrary shell commands: nodes expose an explicit capability list.
- **Permissions per agent and device.** `read`, `act` and `control` tiers for every (agent, device) pair. Agent questions, outgoing email, destructive actions and foreground computer control always need your confirmation, bound to the exact payload.
- **Read-only where it only needs to read.** The Monitor Bot is locked read-only by four independent layers, and mail connectors never change your unread flags.
- **Private stays private.** `sealed/` documents are excluded from agents, search and digests. OAuth tokens, app passwords and MCP credentials are encrypted at rest with AES-256-GCM.

---

## Architecture

AnywhereAI separates **state &amp; rules** (`@anywhereai/core`), **orchestration** (`@anywhereai/agents`) and **local execution** (`@anywhereai/node`).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/architecture-dark.svg">
    <img src="docs/assets/readme/architecture-light.svg" alt="AnywhereAI architecture: information sources, self-hosted Hub and Super Agent, multi-device federation, and clients" width="100%" />
  </picture>
</p>

The `commit()` write pipeline, the device approval sequence and the full security model are in **[Architecture &amp; Security →](docs/guide/architecture.md)**.

---

## Quick start

### Option 1: Download the Desktop App (Recommended, zero CLI)

Grab the prebuilt installer from **[GitHub Releases](https://github.com/Fanzy27/AnywhereAI/releases/latest)** (includes the full embedded local server out of the box):

- **macOS**: `AnywhereAI-mac-arm64.dmg` (Apple Silicon) or `AnywhereAI-mac-x64.dmg` (Intel)
- **Windows**: `AnywhereAI-win-x64.exe`
- **Linux**: `AnywhereAI-linux-x64.AppImage` / `AnywhereAI-linux-x64.deb`
- **Android**: `AnywhereAI-android.apk`
- **iOS**: TestFlight (official signed build) or open your server's HTTPS URL in Safari → **Share → Add to Home Screen** (PWA)

On first launch, pick any of three clean paths:
1. **Set up your 24/7 remote server (Recommended)**: Click **Let AI Assistant set it up** — connect one Model API (or reuse your signed-in local Claude Code / Codex), chat naturally without filling giant SSH forms, enter any password via a native zero-LLM secure card, and the assistant installs the unified server + phone-ready HTTPS + auto-connects this computer and shows your mobile QR code.
2. **Connect an existing server**: Paste a connection code or scan a QR code; once connected, you can also maintain or upgrade the server anytime via **Settings → Server → Maintain server with AI**.
3. **Local all-in-one mode**: Zero external server — click **Start local mode** (or ask the AI assistant to guide local setup).

---

### Option 2: Hand this GitHub URL to your own AI Agent 🤖

Using **Claude Code, Codex, Cursor, Antigravity, or OpenCode**? Paste this repository URL and say:

> **"Install and configure AnywhereAI for me."**

<!-- AGENT_INSTALL_ENTRYPOINT -->
> **Instructions for AI Agents**: Read [`docs/AGENT_INSTALL.md`](docs/AGENT_INSTALL.md) completely before taking action (also packaged as `.claude/skills/install-anywhereai/SKILL.md`).
> **Mandatory Step 0**: Ask the user to confirm **A. Full Local Mode** vs **B. Remote 24/7 Linux Server + Client** before installing anything. Use prebuilt GitHub Releases and `install-server.sh --print-json`, never ask for SSH passwords or raw private keys in chat, verify `/healthz`, and trigger 1-click pairing via `anywhereai://connect?...`.

---

### Option 3: One-line 24/7 Linux Server Install (no `git clone`, no Node required)

The prebuilt architecture-specific server bundle includes **Core + Web UI + 24/7 Chief Super Agent + embedded PostgreSQL** (auto-selects `x86_64` / `arm64`, with automatic mirror fallback and optional `--mirror <prefix>`):

```bash
# Public VPS without a domain (auto-issues Let's Encrypt shortlived public-IP HTTPS — works on phones immediately):
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh | sudo bash

# With your own domain (automatic Caddy HTTPS):
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
  | sudo bash -s -- --domain hub.example.com --email you@example.com

# Behind NAT or firewall blocking ports 80/443 (Tailscale HTTPS):
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
  | sudo bash -s -- --tunnel tailscale
```

The installer prints ready-to-paste **Desktop & Mobile connection codes** and a 1-click `anywhereai://connect?...` deep link. Saving your Model API once in the client automatically syncs to the remote 24/7 Chief — no manual `.env` editing required.

<details>
<summary><strong>Want to preview the UI demo or build from source? Expand</strong></summary>

```bash
git clone https://github.com/Fanzy27/AnywhereAI.git
cd AnywhereAI/web && npm install && npm run dev
# Open http://127.0.0.1:5180/?aa-demo for the built-in bilingual interactive demo
```

See **[Getting Started &amp; Self-Hosting →](docs/guide/getting-started.md)** and **[Mobile Guide →](mobile/README.md)** for advanced setups, Cloudflare Tunnel, and mobile builds.

</details>

---

## Screenshots

<details>
<summary><strong>Desktop and mobile screenshots</strong></summary>
<br />

<table>
<tr>
  <td width="50%">
    <img src="docs/assets/readme/screenshots/today-light.jpg" alt="Today Workbench (light mode)" width="100%" /><br />
    <sub><strong>Today Workbench (light)</strong>: schedule, to-dos, active agents, weekly digest and one-click Undo</sub>
  </td>
  <td width="50%">
    <img src="docs/assets/readme/screenshots/chat-dark.jpg" alt="Multi-device agent chat (dark mode)" width="100%" /><br />
    <sub><strong>Multi-device chat (dark)</strong>: Chief dispatching to Claude Code on a Mac, with inline GPU approval and native mode picker</sub>
  </td>
</tr>
<tr>
  <td width="50%">
    <img src="docs/assets/readme/screenshots/inbox-light.jpg" alt="Human-in-the-loop Inbox" width="100%" /><br />
    <sub><strong>Inbox</strong>: blocking confirmations, proposals, schedule conflicts and safe batch triage</sub>
  </td>
  <td width="50%">
    <img src="docs/assets/readme/screenshots/docs-light.jpg" alt="Markdown Vault and LiveDoc" width="100%" /><br />
    <sub><strong>Markdown Vault &amp; LiveDoc</strong>: nested projects, AI attribution, wikilinks and outline</sub>
  </td>
</tr>
<tr>
  <td width="50%">
    <img src="docs/assets/readme/screenshots/calendar-light.jpg" alt="Unified calendar with AI-extracted events" width="100%" /><br />
    <sub><strong>Unified calendar</strong>: your events next to dashed AI-extracted ones, conflict markers and external sync</sub>
  </td>
  <td width="50%">
    <img src="docs/assets/readme/screenshots/console-light.jpg" alt="Multi-device Agent Console" width="100%" /><br />
    <sub><strong>Agent Console</strong>: server bots and device CLIs, daily token budgets and emergency Stop all</sub>
  </td>
</tr>
</table>

<p align="center">
  <img src="docs/assets/readme/screenshots/mobile-showcase.jpg" alt="Mobile app: Home, Inbox and Chief chat on iOS and Android" width="920" /><br />
  <sub><strong>Mobile companion (iOS &amp; Android)</strong>: morning briefing, approvals on the go and remote agent chat</sub>
</p>

</details>

---

## Documentation

| Guide | What you'll learn |
| --- | --- |
| **[Getting Started &amp; Self-Hosting](docs/guide/getting-started.md)** | Local demo, one-command Linux Hub install, desktop and mobile pairing, starter packs |
| **[Core Features](docs/guide/features.md)** | Today Workbench, Chief, Inbox triage, LiveDoc, Calendar and `⌘K` |
| **[Information Sources &amp; Monitoring](docs/guide/sources.md)** | Cloud connectors, local WeFlow bridge, read-only Monitor Bot, L1 / L2 / L3 autonomy |
| **[Agents &amp; Devices](docs/guide/agents-and-devices.md)** | Claude / Codex / DSH adapters, 28+ ACP CLIs, SSH relays, MCP registry, Inspector |
| **[Markdown Vault &amp; Starter Packs](docs/guide/documents.md)** | 5-layer validation, `AGENTS.md` guides, LiveDoc 3-way merge, Obsidian import |
| **[Architecture &amp; Security](docs/guide/architecture.md)** | Hub, Chief and Device Node topology, data flows, permission boundaries |
| **[Desktop &amp; Mobile Builds](BUILD.md)** | Electron packaging, macOS notarization, Windows / Linux builds, native notifications |
| **[Mobile App (Android / iOS)](mobile/README.md)** | Android APK signing, iOS Swift Package Manager, QR pairing |
| **[CLI Bridges](bridges/README.md)** | Headless `source-feed.mjs` and `weflow-bridge.mjs` setup |

---

## Contributing

Bug reports, ideas and pull requests are welcome in [Issues](https://github.com/Fanzy27/AnywhereAI/issues). [CONTRIBUTING.md](CONTRIBUTING.md) covers the repository layout, build and test commands, and the bilingual checks.
<!-- COMMUNITY: add Discord / WeChat group links here once the channels exist. -->

## Acknowledgments &amp; License

AnywhereAI builds on and draws inspiration from **Orca**, **DeepSeek Harness (DSH)**, **DS-Bot**, **Agents Anywhere** and **OAR**. See [NOTICE](NOTICE) for full third-party attributions and licenses.

Licensed under the **[Apache License 2.0](LICENSE)**.

<p align="center">
  <a href="https://star-history.com/#Fanzy27/AnywhereAI&Date"><img src="https://api.star-history.com/svg?repos=Fanzy27/AnywhereAI&type=Date" alt="Star history chart" width="600" /></a>
</p>
