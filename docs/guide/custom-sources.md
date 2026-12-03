# Universal Custom Information Sources Guide (Meetings, Multi-Platform Chats, Local Folders & Webhooks)

> **English** · [简体中文](custom-sources.zh-CN.md)

---

## 1. Built for Any Data Source—Not Any Single App

AnywhereAI completely decouples **data collection** from **AI monitoring and triage**. Built-in connectors (Gmail, Outlook, Feishu, Slack, Discord, Telegram, WeChat ClawBot) are just ready-made cloud collectors. **Any text you feed into the open ingest API—your own meeting transcripts, local Markdown notes, chats from other platforms, RSS feeds, or internal alerts—receives the exact same full AI monitoring pipeline**:

- **Strict per-subject windowing**: Each chat, contact, or meeting gets its own isolated window and watermark (never cross-contaminating or skipping pending events). Chat threads close after 10 minutes idle or 50 messages; **meeting transcripts (`meeting`) and standalone notes (`note`) close after a fast 1-minute debounce** while keeping multi-chunk uploads grouped in one window.
- **Full titles & long-document reading**: Events accept up to 100,000 characters and a 500-char `title`. The Monitor Bot reads up to 32 KB per window (up to 12,000 chars per event) with full `title` passthrough. For very long transcripts (> 6,000 chars), split into chunks in one batch so zero context is truncated.
- **4-layer read-only Monitor Bot + Vault awareness**: Automatically cross-checks `memory.md`, active projects, people docs, and open todos to filter noise and deduplicate, honoring per-subject natural-language `note` instructions.
- **Tri-routing + L1/L2/L3 autonomy**: Pure facts (`doc_patch`), static reminders (`todo`), and actionable items (`task`, waking Chief **Anywhere**) all pass through 5-layer `commit()` validation with one-click undo.

### Common Use Cases

| Use Case | Typical Data | Recommended Path |
| --- | --- | --- |
| **Saved meeting notes / transcripts / local notes** | `.md` / `.txt` / `.json` from Zoom, Otter, Granola, Feishu Minutes, Tencent Meeting, Whisper, Obsidian | Upload `.md`/`.txt` directly in the UI, or run the zero-dependency `bridges/folder-bridge.mjs` watcher |
| **Any other chat platform** | DingTalk, WeCom, iMessage, QQ, WhatsApp, internal IM, personal WeChat (WeFlow) | Forward via bot webhooks, open-source bridges, or local scripts to `POST /api/v1/ingest/push` |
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

1. Open **Sources → Add source**, choose **Meeting Notes** (External Bridge) or **Generic Webhook / Bridge**;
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

- **DingTalk / WeCom**: Forward enterprise bot or archive callbacks directly to `/api/v1/ingest/push`.
- **macOS iMessage**: Run a local read-only script on your Mac (after granting Full Disk Access) polling `~/Library/Messages/chat.db` by `ROWID`.
- **WhatsApp / QQ**: Forward via WhatsApp Cloud API, `mautrix-whatsapp`, or OneBot v11.
- **Multi-chat bridge loop**: `GET /api/v1/ingest/config` → `POST /api/v1/ingest/catalog` → locally filter unselected chats → `POST /api/v1/ingest/push` → `POST /api/v1/ingest/heartbeat`.

<a id="weflow"></a>

### Compliance Reference Example: Personal WeChat via WeFlow
Personal WeChat has no official history API; open-source [WeFlow](https://github.com/hicccc77/WeFlow) is licensed under **CC BY-NC-SA 4.0 (non-commercial)** and its 5.0+ source requires user-supplied database components. AnywhereAI never bundles WeChat decryption code. If you independently run a working WeFlow instance on your WeChat computer with **Settings → API Service (`127.0.0.1:5031`) + API Token** enabled, you can connect via:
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
| `/api/v1/ingest/push` | `POST` | Primary endpoint: single or `{ events: [...] }` batch (≤500), field aliases (`content`/`body`/`sender`/`channel`/`chat`/`id`), auto-catalog discovery, `?dryRun=true`, `Idempotency-Key` |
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
