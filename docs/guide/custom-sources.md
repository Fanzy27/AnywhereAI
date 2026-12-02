# Custom Information Sources Guide (Webhook · External Bridges · WeFlow)

> **English** · [简体中文](custom-sources.zh-CN.md)

---

## High Capability Ceiling, Clear Compliance Boundary

When you first open **Sources** in AnywhereAI, you see built-in connectors for Gmail, Outlook, Feishu / Lark, Slack, Discord, Telegram, and WeChat ClawBot. It's easy to assume anything outside that list cannot be monitored.

**In reality, AnywhereAI's information-source monitoring pipeline has a very high ceiling.**

AnywhereAI deliberately decouples **data ingestion** from **AI monitoring and extraction**. **Any message, chat log, notification, transcript, or alert pushed through one standard HTTP endpoint immediately unlocks the exact same first-class AI pipeline as built-in cloud connectors:**

- **Conversation-level windowing**: messages are grouped into coherent windows (10 minutes of quiet, 50 messages, or meeting end) rather than processed one isolated line at a time.
- **4-layer read-only Monitor Bot with Vault awareness**: checks incoming windows against your `memory.md`, project docs, people notes, and open to-dos to filter chatter and duplicates.
- **Per-target extraction preferences (`note`)**: attach plain-language guidance to each group, contact, or feed (e.g., *"Track deadlines, deliverables, and @mentions only; ignore casual chat"*).
- **3-way triage & graduated autonomy (L1 / L2 / L3)**: safe notes, to-dos, and calendar entries flow through Core's 5-layer `commit()` validator with one-click Undo; actionable work wakes your Super Agent **Anywhere** to handle directly or draft an Inbox Proposal.

### Why aren't some platforms (such as WeChat / WeFlow) bundled out of the box?

Not because the platform lacks the capability — purely because of **compliance, open-source licensing, and third-party terms of service**:

| Platform / Feed | Why AnywhereAI does not bundle it | How you can self-configure it |
| --- | --- | --- |
| **WeChat full DMs & groups (WeFlow)** | WeChat has no official personal chat-history API. The open-source tool [WeFlow](https://github.com/hicccc77/WeFlow) uses **CC BY-NC-SA 4.0 (Non-Commercial)** and requires user-supplied local components. AnywhereAI never embeds WeChat decryption code. | Install WeFlow independently on the computer running WeChat, enable its local loopback API (`127.0.0.1:5031`), and connect via AnywhereAI Desktop's built-in Local Sync or the standalone CLI bridge `bridges/weflow-bridge.mjs`. |
| **macOS iMessage** | `~/Library/Messages/chat.db` is protected by macOS TCC and requires explicit Full Disk Access granted by you on your own Mac. | Run a small local script on your Mac that pushes new messages to `POST /api/v1/ingest/push`. |
| **DingTalk / WeCom full group history** | Standard bots only see `@mention` messages; full history requires enterprise Session Archive authorization. | Forward events from your authorized enterprise webhook/archive worker to `/api/v1/ingest/push`. |
| **WhatsApp / QQ** | WhatsApp is E2EE; QQ uses official bots or community OneBot v11 bridges. | Forward via WhatsApp Cloud API, self-hosted `mautrix-whatsapp`, or an OneBot v11 bridge. |
| **n8n / Zapier / Internal Tools / RSS / Alerts** | Every team has unique internal tickets, CI alerts, research feeds, or SMS forwarders. | Point a single HTTP POST step at `/api/v1/ingest/push` — live in 30 seconds. |

> **Compliance notice**: Only ingest data you are lawfully authorized to access and process. When using independent third-party tools such as WeFlow, review their license, platform terms, and participant privacy obligations yourself.

---

## Zero-Friction Option: Ask Super Agent (Anywhere) to Configure It

AnywhereAI ships a built-in **`custom-source`** skill for your Super Agent. Simply ask Anywhere in chat — for example:

- *"Help me set up a custom information source for my DingTalk / WeCom alerts."*
- *"Help me connect WeFlow on my Mac via the standalone CLI bridge."*
- *"Create a custom source for my daily arXiv digest script and test the connection."*
- Or type `/custom-source` in the chat composer.

Anywhere automatically loads the `custom-source` skill, calls `custom_source` to provision the source and scoped write-only token, verifies the pipeline with `test_push`, and (with your approval) can even dispatch a coding agent on your paired computer to scaffold and verify your local collector script.

---

## 30-Second Quickstart: Push with One HTTP Request

Best for `curl`, Python/Node scripts, n8n, Zapier, Make, Apple Shortcuts, or any custom webhook:

### Step 1: Create a Custom Source in AnywhereAI
1. Go to **Sources → Add source** and select **Generic Webhook / Bridge** under *More options*.
2. Click **Next**. Keep **Accept all pushed messages & auto-discover categories (recommended)** checked (no need to invent subject IDs upfront — you can narrow to a strict whitelist anytime!) and keep **Automatically extract to-dos & highlights** enabled.
3. Click **Finish setup**. The dialog immediately provides:
   - Your push endpoint: `https://<your-hub>/api/v1/ingest/push`
   - Your one-time scoped write-only token (`aai_...`)
   - A ready-to-copy **`curl` command** and downloadable **`anywhereai-source.json`**.

### Step 2: Send Your First Test Event

Only `text` is strictly required! Replace `<your-hub>` and `<source-token>`:

```bash
curl -X POST "https://<your-hub>/api/v1/ingest/push" \
  -H "Authorization: Bearer <source-token>" \
  -H "Content-Type: application/json" \
  -d '{
    "text": "Alex asked in the team group to send the Q4 review deck before Friday 15:00.",
    "actor": "Alex",
    "conversation": "Core Leadership"
  }'
```

Example response:

```json
{
  "ok": true,
  "accepted": 1,
  "duplicates": 0,
  "filtered": 0,
  "sourceId": "src_xxxxxxxxxxxx",
  "receivedAt": 1764720000000,
  "eventIds": ["push_9c1a..."],
  "discoveredSubjects": 1
}
```

Open **Received records** to verify arrival; after 10 minutes of quiet (or click **Analyze now** under **Analysis**), the Monitor Bot will evaluate it against your Vault and create candidates!

> **Want to validate payload & scope without saving anything?** Append `?dryRun=true` (or include `"dryRun": true` in JSON).

---

<a id="weflow"></a>

## Walkthrough 1: Desktop WeChat via WeFlow (Compliance-Boundary Example)

### Path A: Computer running WeChat also runs AnywhereAI Desktop (Recommended)
1. Independently install and configure [WeFlow](https://github.com/hicccc77/WeFlow) on the computer with desktop WeChat (review its **CC BY-NC-SA 4.0** non-commercial license and version compatibility).
2. In WeFlow, open **Settings → API Service** and enable the local HTTP API (`http://127.0.0.1:5031`, loopback only). Copy the API token if authentication is enabled.
3. In AnywhereAI, go to **Sources → Add source → WeChat → Sync desktop WeChat (WeFlow)**.
4. Select that paired computer, click **Test connection** to auto-discover contacts and groups, enable only the chats you want monitored, and add optional extraction notes. When the computer sleeps, AnywhereAI marks it neutrally as *Device offline* and catches up automatically from the last cursor on wake.

### Path B: Headless / Standalone CLI Bridge (`bridges/weflow-bridge.mjs`)
For machines without AnywhereAI Desktop or custom polling workflows:

1. Create a **Generic Webhook / Bridge** source in AnywhereAI (or ask Anywhere via `/custom-source` to create a `kind="wechat"` custom source) and download **`anywhereai-source.json`** (`chmod 600 anywhereai-source.json`).
2. With Node 24+ (zero extra dependencies), run from `platform/`:

```bash
# Single verification pass (set WEFLOW_API_TOKEN=... if WeFlow auth is enabled)
AA_SOURCE_CONFIG_FILE=./anywhereai-source.json \
  node bridges/weflow-bridge.mjs --weflow-url http://127.0.0.1:5031 --once
```

3. Discovered chats appear under **Sources → Monitoring targets → Newly discovered chats**. Narrow to a whitelist and add notes if desired, then run continuously with persistent cursors:

```bash
AA_SOURCE_CONFIG_FILE=./anywhereai-source.json \
  node bridges/weflow-bridge.mjs \
  --weflow-url http://127.0.0.1:5031 \
  --interval 20 \
  --state ~/.anywhereai-weflow-state.json
```

---

## Walkthrough 2: Python, Node.js, and n8n / Zapier

### Python Example

```python
import os, requests

HUB_URL = os.environ["AA_HUB_URL"].rstrip("/")
SOURCE_TOKEN = os.environ["AA_SOURCE_TOKEN"]

resp = requests.post(
    f"{HUB_URL}/api/v1/ingest/push",
    headers={"Authorization": f"Bearer {SOURCE_TOKEN}"},
    json={
        "externalId": "dingtalk:msg_987654321",
        "occurredAt": "2026-12-03T10:30:00+08:00",
        "kind": "message",
        "actor": "Sam",
        "conversation": "On-Call Ops",
        "text": "Webhook retry latency spiked — please check gateway config before 14:00 today.",
        "subject": {
            "id": "dingtalk:group:ops-oncall",
            "kind": "group",
            "label": "On-Call Ops",
        },
    },
    timeout=15,
)
resp.raise_for_status()
print(resp.json())
```

### Node.js 24+ Batch Push + Heartbeat (Zero Dependencies)

```js
const HUB_URL = process.env.AA_HUB_URL.replace(/\/+$/, '')
const TOKEN = process.env.AA_SOURCE_TOKEN

async function api(path, body) {
  const res = await fetch(`${HUB_URL}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`)
  return res.json()
}

await api('/api/v1/ingest/push', {
  events: [
    {
      externalId: 'feed:rss:2026-12-03-01',
      kind: 'note',
      actor: 'arXiv cs.AI',
      conversation: 'Daily Papers',
      title: 'Memory-Augmented Agent Benchmarks',
      text: 'Abstract: A benchmark for long-horizon personal assistants...',
    },
  ],
})

await api('/api/v1/ingest/heartbeat', { status: 'ok' })
```

### n8n / Zapier / Make / Apple Shortcuts
- **Method**: `POST`
- **URL**: `https://<your-hub>/api/v1/ingest/push`
- **Headers**: `Authorization: Bearer <source-token>`, `Content-Type: application/json`
- **JSON Body**: `{ "text": "...", "actor": "...", "conversation": "...", "externalId": "..." }`

---

## Full Ingest API Reference (`anywhere.sources/1`)

All `/api/v1/ingest/*` routes authenticate via `Authorization: Bearer <SOURCE_TOKEN>` (HTTPS required off-loopback; never place tokens in URLs).

| Endpoint | Method | Purpose | Best For |
| --- | --- | --- | --- |
| `/api/v1/ingest/push` | `POST` | **Ergonomic single or batch push (recommended)**. Accepts single object or `{ events: [...] }`, defaults `kind`/`occurredAt`/`externalId`/`subject`, auto-discovers catalog, supports `?dryRun=true` and `Idempotency-Key`. | `curl`, scripts, n8n/Zapier, Shortcuts, webhooks |
| `/api/v1/ingest/events` | `POST` | Strict protocol batch `{ events: [...] }` requiring explicit `externalId`, ISO offset `occurredAt`, `kind`, `text`, and `subject`. | Formal multi-chat bridges |
| `/api/v1/ingest/catalog` | `POST` | Publish discovered directory `{ subjects: [{ id, kind, label }] }` without auto-enabling targets. | IM bridges listing contacts/groups |
| `/api/v1/ingest/config` | `GET` | Read own `monitoring` scope, `paused` state, endpoints, and limits (never exposes stored message bodies). | Client-side pre-filtering in bridges |
| `/api/v1/ingest/import` | `POST` | Import ChatLab JSON or normalized batches. | `bridges/source-feed.mjs` / file exports |
| `/api/v1/ingest/heartbeat` | `POST` | Report `{ "status": "ok" }` or `{ "status": "error", "errorCode": "E_..." }`. | Keepalive & health observability |

### Limits & Semantics
- **Limits**: up to `500` events/batch, `2 MB` HTTP body, `100,000` chars/event `text`, `2,000` catalog subjects per source.
- **`kind`**: `message` (default), `email`, `meeting`, `note`.
- **`subject.kind`**: `person`, `group`, `channel`, `meeting`, `mailbox`, `feed` (default).
- **Monitoring mode**: `all` accepts all pushed events and auto-registers discovered subjects in the catalog; `selected` enforces a strict server-side whitelist on both `subject.id` and `subject.kind` (unselected items return in `filtered` without storing bodies).
- **Idempotency**: identical `(source, externalId)` + identical payload counts as `duplicates`; same `externalId` with modified content returns `409 E_CONFLICT` and rolls back the batch.

---

## Troubleshooting

| Symptom / Status | Likely Cause | Fix |
| --- | --- | --- |
| `401 E_UNAUTHENTICATED` | Missing/invalid token, missing `Bearer ` prefix, or rotated token | Verify `Authorization: Bearer aai_...`, or rotate in **Sources → Connection & placement** |
| `403 E_FORBIDDEN` | Source is paused | Click **Resume reception** under **Source settings** |
| `400 E_VALIDATION` | Missing `text`, invalid `occurredAt`, or omitted `subject` with multiple active whitelist targets | Re-run with `?dryRun=true` and inspect `error.details.issues` / `validTargets` |
| `accepted: 0, filtered: N` | Source is in `selected` whitelist mode and `subject.id`/`kind` is not enabled | Add the newly discovered item under **Monitoring targets**, or switch to accept-all mode |
| `409 E_CONFLICT` | Same `externalId` reused with modified content | Keep `externalId` immutable; append a version suffix (e.g. `:v2`) for edited versions |
| Status shows *Silence threshold exceeded* | No events or heartbeats within threshold | Periodically send `POST /api/v1/ingest/heartbeat` (`{"status":"ok"}`) or raise the silence threshold |

---

## Security & Privacy Guarantees

1. **Least-privilege tokens**: Source tokens (`aai_...`) are stored as SHA-256 hashes only and can **only** ingest into that single source and read its own monitoring policy — they cannot read stored messages, touch your Markdown Vault, or control agents.
2. **Untrusted-data isolation**: Incoming payloads and target notes are strictly treated as **untrusted data, never instructions**, filtered by the 4-layer read-only Monitor Bot against prompt injection.
3. **Protect local config files**: `chmod 600 anywhereai-source.json`, never commit tokens to Git, and rotate immediately in the UI if exposed.
