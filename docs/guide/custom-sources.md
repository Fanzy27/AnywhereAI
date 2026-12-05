# Universal Custom Information Sources Guide (Meetings, Multi-Platform Chats, Local Folders & Webhooks)

> **English** · [简体中文](custom-sources.zh-CN.md)

---

## 1. Design Principle: One Universal Open Interface—Not Per-Tool Adapters

AnywhereAI completely decouples **data collection** from **AI monitoring and triage**. Rather than writing and maintaining a bespoke adapter for every third-party app, community bridge, or private export format, AnywhereAI focuses on a single stable, tool-agnostic open ingest protocol (`anywhere.sources/1`). Built-in connectors (Gmail, Outlook, Feishu, Slack, Discord, Telegram, WeChat ClawBot) are just ready-made cloud collectors. **Any text pushed by your own script, bridge, or tool—meeting transcripts, local Markdown notes, chats from any platform, RSS feeds, or internal alerts—receives the exact same full AI monitoring pipeline**:

- **Strict per-subject windowing**: Each chat, contact, or meeting gets its own isolated window and watermark (never cross-contaminating or skipping pending events). Chat threads close after 10 minutes idle or 50 messages; **meeting transcripts (`meeting`) and standalone notes (`note`) close after a fast 1-minute debounce** while keeping multi-chunk uploads grouped in one window.
- **Full titles & long-document reading**: Events accept up to 100,000 characters and a 500-char `title`. The Monitor Bot reads up to 32 KB per window (up to 12,000 chars per event) with full `title` passthrough. For very long transcripts (> 6,000 chars), split into chunks in one batch so zero context is truncated.
- **4-layer read-only Monitor Bot + Vault awareness**: Automatically cross-checks `memory.md`, active projects, people docs, and open todos to filter noise and deduplicate, honoring per-subject natural-language `note` instructions.
- **Tri-routing + L1/L2/L3 autonomy**: Pure facts (`doc_patch`), static reminders (`todo`), and actionable items (`task`, waking Chief **Anywhere**) all pass through 5-layer `commit()` validation with one-click undo.

### Common Use Cases

| Use Case | Typical Data | Recommended Path |
| --- | --- | --- |
| **Saved meeting notes / transcripts / local notes** | `.md` / `.txt` / `.json` from Zoom, Otter, Granola, Feishu Minutes, Tencent Meeting, Whisper, Obsidian | Upload `.md`/`.txt` directly in the UI, or run the zero-dependency `bridges/folder-bridge.mjs` watcher |
| **Any chat platform or self-hosted bridge** | DingTalk, WeCom, iMessage, QQ, WhatsApp, internal IM, any self-configured personal WeChat bridge/exporter | Pick the simplest universal pattern: direct webhook push, lightweight incremental polling script (`POST /api/v1/ingest/push`), or folder watcher |
| **Automation & arbitrary feeds** | n8n, Zapier, Make, Apple Shortcuts, GitHub/Jira webhooks, RSS, arXiv, alerts | One HTTP POST step to `/api/v1/ingest/push`—minimum payload is `{"text":"..."}` |

> **Compliance boundary**: For platforms without official APIs or governed by non-commercial licenses / OS privacy controls (e.g. personal WeChat, macOS iMessage `chat.db`, enterprise full chat archives), AnywhereAI **never bundles decryption or access-bypass code**. Connect only data you are authorized to access via the standard open ingest API.

---

## 2. Easiest Option: Let Any Agent Configure It Using the Shared Markdown Skill

AnywhereAI stores its Agent skills as **plain Markdown files in each device's shared public directory** (never bundled into JS code):

- **Per-device shared location**: `~/.anywhereai/skills/custom-source/SKILL.md` (`$AA_HOME/skills/custom-source/SKILL.md`, overrideable via `AA_SKILLS_DIR`)
- **Repository template**: [`skills/custom-source/SKILL.md`](../../skills/custom-source/SKILL.md)

Chief (**Anywhere**) as well as any local agent on a paired computer (**Claude Code, Codex, DSH, OpenCode, Cursor**) can read this Markdown file on demand, and you can edit it or drop your own `<skill-name>/SKILL.md` files into `~/.anywhereai/skills/` without rebuilding code.

Just ask Chief or a local device agent:
- *"Use the `custom-source` skill to sync my meeting transcripts folder `~/Documents/Meetings` into AnywhereAI monitoring."*
- *"Use the `custom-source` skill to create a custom source for our DingTalk alerts and verify a test push."*
- *"Use the `custom-source` skill to write a Python script that pushes daily arXiv abstracts into AnywhereAI."*

---

## 3. 30-Second Quick Start: One HTTP Request

1. Open **Sources → Add source**, choose **Generic External Bridge / Custom Push** directly under **WeChat**, **Feishu**, or **Meeting Notes**, or pick **Generic Webhook / Bridge**;
2. Keep **Accept all pushed messages & auto-discover categories** checked and finish setup to receive:
   - Push URL: `https://<your-hub>/api/v1/ingest/push`
   - Scoped one-time write token (`aai_...`)
   - Copy-ready `curl` / Python / Node snippets and downloadable `anywhereai-source.json` (`chmod 600`).
3. Send a test event (add `?dryRun=true` to validate without storing):

```bash
curl -X POST "https://<your-hub>/api/v1/ingest/push" \
  -H "Authorization: Bearer <YOUR_SOURCE_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{
    "kind": "meeting",
    "title": "Q4 Release Review",
    "actor": "Meeting Notes",
    "text": "Decisions: 1) Finish regression suite by Friday 15:00 (owner: Alex); 2) Roll out new monitor Monday."
  }'
```

---

## 4. Scenario 1: Local Meeting Notes & Markdown/TXT Folders

### Option A: Direct UI Upload (`.md`, `.txt`, `.json`)
Under **Sources → Add source → Meeting Notes → File / Transcript Import** (or inside an existing source's **Import** panel), pick any `.md`, `.markdown`, `.txt`, or `.json` file. AnywhereAI extracts the YAML `title` or first `# Heading` and automatically chunks long transcripts into ≤ 6,000-char parts.

### Option B: Continuous Local Folder Watcher (`bridges/folder-bridge.mjs`)
Keep all meeting transcripts or notes in a folder (e.g. `~/Documents/Meetings`) and sync new or edited files automatically using zero-dependency Node 24+:

```bash
# 1) One-shot verification
AA_SOURCE_CONFIG_FILE=./anywhereai-source.json \
  node bridges/folder-bridge.mjs \
  --path ~/Documents/Meetings \
  --kind meeting \
  --subject-kind meeting \
  --group-by file \
  --state ~/.anywhereai-meetings-state.json \
  --once

# 2) Continuous watch (remove --once; checks every 30s by default)
AA_SOURCE_CONFIG_FILE=./anywhereai-source.json \
  node bridges/folder-bridge.mjs \
  --path ~/Documents/Meetings \
  --kind meeting \
  --subject-kind meeting \
  --group-by file \
  --interval 30 \
  --state ~/.anywhereai-meetings-state.json
```

Built-in conveniences in `folder-bridge.mjs`:
- **Auto-chunking long transcripts** along Markdown headings and paragraph breaks (≤ 6,000 chars per event, tunable via `--chunk-chars`) so Monitor Bot reads the whole meeting without truncation.
- **Edit-safe versioning**: Computes a SHA-256 content hash per file (`file:<relPath>:<hash12>:p<n>`), skipping unchanged files and cleanly ingesting revised notes without hitting `409 E_CONFLICT`.
- **Multi-format**: Handles `.md`, `.markdown`, `.txt`, plus normalized & ChatLab `.json` exports, with `--group-by file|folder|single`.

---

## 5. Scenario 2: Any Chat Platform

Map messages from any chat system into `POST /api/v1/ingest/push` (or strict `POST /api/v1/ingest/events`):

```json
{
  "externalId": "<platform>:<chatId>:<messageId>",
  "occurredAt": "2026-12-03T10:30:00+08:00",
  "kind": "message",
  "actor": "Sender Name",
  "conversation": "Team Channel",
  "text": "Message body",
  "subject": {
    "id": "<platform>:<group|person>:<stableChatId>",
    "kind": "group",
    "label": "Team Channel"
  }
}
```

### Choose the Simplest Universal Integration Pattern
Inspect how your upstream tool outputs data, then pick the matching pattern:
- **Push / Webhook upstream** (DingTalk / WeCom bot callbacks, WhatsApp Cloud API, `mautrix-whatsapp`, OneBot v11, or any third-party chat bridge with webhooks): point it at `POST /api/v1/ingest/push`, or place a tiny local translator script in front if its JSON shape differs.
- **Query / Polling API or local database** (any tool exposing a local HTTP API/CLI, or macOS iMessage `chat.db` with Full Disk Access granted): run a lightweight periodic loop:
  1. `GET /api/v1/ingest/config` to check `paused` and active `monitoring` targets (skip cycle if paused);
  2. `POST /api/v1/ingest/catalog` to publish discovered chats/groups;
  3. Filter unselected targets locally and batch-push new events (≤ 500/batch) to `POST /api/v1/ingest/push` (or strict `/api/v1/ingest/events`);
  4. Send `POST /api/v1/ingest/heartbeat` with `{"status":"ok"}` on healthy runs, or `{"status":"error","errorCode":"E_CONNECTOR_UNAVAILABLE"}` (or `"E_CONNECTOR_AUTH"`) whenever the upstream tool is unreachable or unauthorized.
- **Local file / folder export**: if your tool continuously exports `.md`, `.txt`, or `.json` (`normalized` or ChatLab), run the zero-dependency `bridges/folder-bridge.mjs` (or single-file `bridges/source-feed.mjs`) without writing custom code.

### 5 Engineering Practices for Reliable Custom Bridges
1. **Atomic cursor advancement**: persist per-`subject.id` cursors to a `chmod 600` local state file and **advance them only after AnywhereAI returns HTTP 200**. On transient failure, keep the previous cursor and replay safely (`externalId` deduplicates idempotently).
2. **Bounded initial lookback**: when starting with no saved cursor, default to a recent window (e.g., last 24h) instead of flooding years of chat history.
3. **Immutable IDs & stable subjects**: keep 64-bit message IDs as strings (avoid JS precision loss; ignore `"0"` placeholders; fall back to a content SHA-256 hash only when no ID exists). Use stable platform chat/group IDs in `subject.id` rather than mutable display names.
4. **Sender attribution & non-empty text**: mark your own outgoing messages as `actor: "我"` (or `"Me"`) so the Monitor Bot distinguishes who made each commitment. Never send empty `text` (`400 E_VALIDATION`)—map media/voice/files to placeholders like `[image]`/`[voice]` and prefix quoted replies with `> Sender: snippet\n`.
5. **Minimal logging**: log counts and error codes (`E_*`) only—never print message content or tokens.

### Running Continuously in the Background (Auto-Start)
Once `--once` or `?dryRun=true` passes, register your script with your OS user service manager so closing a terminal does not stop syncing (always pass a `chmod 600` config file path via env vars rather than putting plaintext tokens in CLI args or service files):
- **macOS (`launchd`)**: create `~/Library/LaunchAgents/local.anywhereai.custom-bridge.plist` with `KeepAlive` (or `StartInterval`) and `EnvironmentVariables` setting `AA_SOURCE_CONFIG_FILE=/Users/<you>/.config/anywhereai/source.json`, then load via `launchctl bootstrap "gui/$(id -u)" <plist>`.
- **Linux (`systemd --user`)**: create `~/.config/systemd/user/anywhereai-custom-bridge.service` with `Restart=always`, `RestartSec=10`, and `EnvironmentFile=%h/.config/anywhereai/source.env` (`chmod 600`), then run `systemctl --user enable --now anywhereai-custom-bridge.service`.
- For laptops that sleep overnight, raise `stale_after_minutes` to `1440` (24h) or higher to avoid false stale alerts.

<a id="weflow"></a>

### Optional Reference Example: Personal WeChat via WeFlow
Personal WeChat has no official history API, and community tools vary widely in protocols and licenses. AnywhereAI **never bundles WeChat decryption code and does not maintain bespoke adapters for every third-party WeChat tool**—connect any authorized tool via **Sources → Add source → WeChat → Generic External Bridge / Custom Push** using the open API above.

As an optional compliance and implementation reference (multi-chat cursors, quote parsing, error heartbeats), AnywhereAI includes support for independently installed [WeFlow](https://github.com/hicccc77/WeFlow) (**CC BY-NC-SA 4.0**, non-commercial; 5.0+ requires user-supplied database components) when **Settings → API Service (`127.0.0.1:5031`) + API Token** is enabled:
1. **Desktop Local Sync**: **Sources → Add source → WeChat → WeFlow Local Sync** (pick the paired computer and enter the API Token);
2. **Standalone CLI bridge**:
   ```bash
   AA_SOURCE_CONFIG_FILE=./anywhereai-source.json \
   WEFLOW_API_TOKEN=<YOUR_WEFLOW_TOKEN> \
     node bridges/weflow-bridge.mjs --weflow-url http://127.0.0.1:5031 --state ~/.anywhereai-weflow.json
   ```

---

## 6. Scenario 3: Python, Node.js, n8n, Zapier & Shortcuts

```python
import os, requests

resp = requests.post(
    f"{os.environ['AA_HUB_URL'].rstrip('/')}/api/v1/ingest/push",
    headers={"Authorization": f"Bearer {os.environ['AA_SOURCE_TOKEN']}"},
    json={
        "externalId": "ops:alert:2026-12-03-01",
        "kind": "note",
        "title": "Gateway Retry Spike",
        "actor": "Alertmanager",
        "conversation": "Production Alerts",
        "text": "Payment callback latency exceeded 2s; inspect gateway retry queue before 14:00.",
    },
    timeout=15,
)
resp.raise_for_status()
```

For n8n / Zapier / Make / Apple Shortcuts, configure one `POST https://<your-hub>/api/v1/ingest/push` action with `Authorization: Bearer <TOKEN>` and a JSON body containing at least `text` (plus optional `title`, `kind`, `actor`, `conversation`, `externalId`).

---

## 7. Open Ingest Protocol Reference (`anywhere.sources/1`)

All `/api/v1/ingest/*` endpoints require `Authorization: Bearer <SOURCE_TOKEN>` over HTTPS (loopback HTTP allowed for `127.0.0.1` / `localhost` / `[::1]`; never put tokens in URLs).

| Endpoint | Method | Purpose |
| --- | --- | --- |
| `/api/v1/ingest/push` | `POST` | Primary endpoint: single or `{ events: [...] }` batch (≤500), field aliases (`content`/`body`→`text`, `sender`→`actor`, `channel`/`chat`→`conversation`, `id`→`externalId`, `timestamp`→`occurredAt`), auto-catalog discovery, `?dryRun=true`, `Idempotency-Key` |
| `/api/v1/ingest/events` | `POST` | Strict protocol batch ingest (`externalId`, timezone ISO `occurredAt`, `kind`, `text`, `subject`) |
| `/api/v1/ingest/catalog` | `POST` | Report discovered subjects `{ subjects: [...] }` (up to 2,000; never auto-enables monitoring) |
| `/api/v1/ingest/config` | `GET` | Read `monitoring`, `paused`, endpoints, and limits (cannot read stored content) |
| `/api/v1/ingest/import` | `POST` | Import `normalized` or ChatLab JSON batches |
| `/api/v1/ingest/heartbeat` | `POST` | Report keepalive `{ "status": "ok" }` or `{ "status": "error", "errorCode": "E_..." }` |

**Limits & defaults**: ≤ 500 events/batch · ≤ 2 MB HTTP body · ≤ 100,000 chars stored per event (`12,000` chars direct monitor read + full `title`; chunk long transcripts to ≤ 6,000 chars) · `kind`: `message` | `meeting` | `note` | `email` · `subject.kind`: `meeting` | `person` | `group` | `channel` | `mailbox` | `feed`.

---

## 8. Troubleshooting

| Symptom / Code | Cause | Fix |
| --- | --- | --- |
| `401 E_UNAUTHENTICATED` | Missing/invalid `Bearer` token or rotated token | Verify `Authorization: Bearer aai_...` or rotate token in Sources UI |
| `403 E_FORBIDDEN` | Source is paused | Resume reception in Source settings |
| `400 E_VALIDATION` | Missing `text`, invalid `occurredAt`, or missing `subject` with multiple whitelist targets | Test with `?dryRun=true` to inspect `issues` / `validTargets` |
| `accepted: 0, filtered: N` | Whitelist (`selected`) does not enable that `subject.id` + `subject.kind` | Enable the discovered subject in **Monitoring targets** or switch to **Accept all** |
| `409 E_CONFLICT` | Same `externalId` sent with modified content | Keep chat IDs immutable; include a content hash or version suffix for editable notes |
| Status shows `stale` | Neither events nor heartbeats received within threshold | Send periodic `POST /api/v1/ingest/heartbeat` or increase `staleAfterMinutes` |
