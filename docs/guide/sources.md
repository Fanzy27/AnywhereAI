# Information Sources & 24/7 Monitoring Pipeline

AnywhereAI continuously watches the channels you choose, filters out noise, turns real commitments into structured tasks, calendar entries, and project notes — and escalates complex work to your Super Agent.

---

## Dual-Placement Architecture

Core principle: **run in the cloud 24/7 whenever an official API allows it; fall back to your local device only when data lives solely on your computer.**

| Placement | Where It Runs | Online Behavior | Supported Platforms |
| --- | --- | --- | --- |
| **`cloud`** | AnywhereAI Core Server | **7×24 always-on** — works even when your laptop is closed | Gmail, Outlook / M365, IMAP Email, Feishu / Lark, Slack, Discord, Telegram, WeChat ClawBot, External Calendars (ICS / CalDAV / Feishu) |
| **`local_device`** | Desktop App built-in `DeviceNode` | Runs while your computer is awake; gracefully marks `device_offline` when asleep and **automatically catches up from its last cursor** on wake | WeChat via local open-source **WeFlow** (strictly `127.0.0.1` loopback only) |
| **`bridge`** | Zero-dependency standalone Node 24 CLI (`bridges/`) | Pushes filtered events over `anywhere.sources/1` HTTP | Local meeting notes / Markdown / TXT folders (`bridges/folder-bridge.mjs`), any chat platform (DingTalk, WeCom, WhatsApp, QQ, macOS iMessage, internal IM), webhooks/scripts, JSON feed watcher (`bridges/source-feed.mjs`), or headless WeFlow (`bridges/weflow-bridge.mjs`) |
| **`manual`** | Direct browser / app import | On-demand import | `.md` / `.txt` meeting notes & transcripts (auto-chunked), normalized JSON, ChatLab JSON exports, Quick Capture |

---

## Supported Platforms & Auth Methods

| Platform | Placement | Recommended Connection | Compliance & Privacy Guardrails |
| --- | --- | --- | --- |
| **Gmail** | Cloud 24/7 | One-click Google OAuth2 + PKCE popup (`gmail.readonly`) | Strictly read-only; never alters unread flags; automatic `refresh_token` rotation |
| **Outlook / M365** | Cloud 24/7 | One-click Microsoft Graph OAuth2 + PKCE (`Mail.Read`) | Works with personal Outlook/Hotmail and enterprise M365; strictly read-only |
| **Universal IMAP** | Cloud 24/7 | Built-in presets (QQ, 163, iCloud, Gmail, Fastmail, Custom) + App Password | Uses `EXAMINE` and `BODY.PEEK[]` only — zero mailbox mutation |
| **Feishu / Lark** | Cloud 24/7 | One-click OAuth2 + PKCE popup (CN & Global) or App ID/Secret WebSocket | Reads user chats/groups directly without adding bots to every group |
| **Slack** | Cloud 24/7 | One-click OAuth v2 popup (`user_scope` read-only) or Socket Mode tokens | Supports token rotation; reads only channels you explicitly enable |
| **Discord** | Cloud 24/7 | Official Bot OAuth2 install popup + Gateway | Official Bot API only (no ToS-violating self-bots); explicit channel scope |
| **Telegram** | Cloud 24/7 | Official `@BotFather` Bot Token (`getUpdates` long polling) | Supports group monitoring and forwarded messages with original sender attribution |
| **WeChat (Path A: ClawBot)** | Cloud 24/7 | Official WeChat QR code login (iLink API) | Zero third-party install; forward any chat, voice, or file to ClawBot for 24/7 ingestion |
| **WeChat (Path B: Custom Bridge / Local WeFlow)** | Bridge / Local Device | Generic External Bridge (`POST /api/v1/ingest/push`) for any self-configured tool, or optional local WeFlow (`127.0.0.1:5031`) | Tool-agnostic open API; AnywhereAI never bundles decryption or per-tool extractors |
| **Calendars** | Cloud 24/7 | Feishu Calendar v4 · CalDAV (`If-Match` / `412` conflict cards) · ICS (`304` + RRULE) | Two-way sync with SSRF/loopback protection |

> **Explicit Scope Mandatory**: You cannot enable a source without selecting which exact contacts, groups, channels, or folders to monitor. Scope filtering is enforced **server-side** in Core so unselected messages are never stored or analyzed.

---

## How the Extraction & Triage Pipeline Works

1. **Smart Windowing**: Incoming events per conversation/channel are grouped into coherent windows (triggered after **10 minutes of silence**, **50 messages**, or a meeting end).
2. **Isolated Read-Only Monitor Bot**: Each window is processed in its own disposable worker session by the built-in **Monitor Bot**, which receives a cached Vault overview and reads your Markdown docs under **4-layer hard read-only isolation** (tool allowlist + `read-only` sandbox + pre-execute gate + 6-tool fail-closed MCP whitelist).
3. **3-Way Candidate Triage**:
   - **Document Patch / To-do / Calendar Event (`doc_patch` / `todo`)**: Routed through your source autonomy policy, then written cleanly through Core's 5-layer `commit()` pipeline with one-click Undo.
   - **Actionable Task Escalation (`task_candidate`)**: Wakes your **Super Agent (Chief)**, which inspects full Vault context and either completes safe internal work directly, files a tracked to-do, or drafts a structured **Proposal** in your Inbox for your approval.
   - **Noise (`window_skip`)**: Quietly archived without creating Inbox clutter.

---

## Graduated Autonomy Levels

Configure autonomy per source in **Settings → Autonomy**:

| Level | Behavior |
| --- | --- |
| **L1 — Ask every time** *(default)* | Every extracted note, task, or proposal lands in your Inbox for review (with one-click batch approval for low-risk items) |
| **L2 — Auto-apply append-only** | Safe additions (appending a log line, adding a non-conflicting to-do) apply automatically with Undo receipts in Weekly Digest; modifications still ask |
| **L3 — Auto-apply (explicit opt-in)** | Applies structured document updates automatically; `system/AGENTS.md`, `sealed/` documents, and any external side effects (sending emails, running scripts) remain permanently protected |

## Custom Sources & Open Ingest API (`anywhere.sources/1`)

AnywhereAI's monitoring pipeline is completely general-purpose and is not limited to built-in cloud connectors. Any meeting transcript folder, Markdown/TXT notes directory, chat history from any platform, webhook, or script pushed via **`POST /api/v1/ingest/push`** (minimal payload: `{"text": "..."}`) or the full bridge protocol immediately receives per-subject windowing (including fast 1-minute debounce for `meeting`/`note` batches), full title + long-text pass-through, the 4-layer read-only Monitor Bot, Vault deduplication, L1/L2/L3 autonomy, Inbox triage, and Super Agent escalation.

On every paired device, the companion Agent Skill is synced as a plain Markdown file in the device's shared public skills directory (`~/.anywhereai/skills/custom-source/SKILL.md`, overrideable via `AA_SKILLS_DIR`) — never bundled into code — so both Super Agent and local agents (Claude Code, Codex, DSH, OpenCode, etc.) can read it on demand and help wire up any custom source:

- **[Custom Information Sources Guide (English)](custom-sources.md)**
- **[自定义信息源接入指南（简体中文）](custom-sources.zh-CN.md)**
- **[Standalone CLI Bridges (`bridges/README.md`)](../../bridges/README.md)**
- **[Shared Per-Device Markdown Skills (`skills/README.md`)](../../skills/README.md)**
