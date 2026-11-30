# System Architecture & Security

AnywhereAI separates **state & rules** (`@anywhereai/core`), **autonomous reasoning** (`@anywhereai/agents`), and **device execution** (`@anywhereai/node`) into clean, auditable boundaries. Your personal server acts as the durable Hub, while every computer connects outbound as a scoped Device Node.

---

## High-Level Topology

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../assets/readme/architecture-dark.svg">
    <img src="../assets/readme/architecture-light.svg" alt="AnywhereAI Platform Architecture" width="100%">
  </picture>
</p>

---

## Three Core Data Flows

### 1. Validated Document Write Pipeline (`commit()`)

Every document edit — whether from a human in LiveDoc, the Super Agent, a local CLI agent, an external calendar sync, or the source extraction pipeline — travels through the same single write gate in `@anywhereai/core`:

```mermaid
flowchart LR
  A["Human / Super Agent / CLI Agent / Sync"] --> B["Core commit(changeset)"]
  B --> C{"5-Layer Validation\n& AGENTS.md Receipts"}
  C -- "Invalid" --> D["Structured Error\n(code, line, expected, fix)"]
  C -- "Valid" --> E["Postgres + pgvector\n& Markdown Vault"]
  E --> F["Atomic Changeset\n(1-Click Undo)"]
  E --> G["SSE Replay Stream\n→ Instant Multi-Client Sync"]
```

### 2. Multi-Device Agent Orchestration & Approvals

Devices never expose inbound ports. Each desktop machine maintains a single authenticated outbound WebSocket (`WSS`) to Core:

```mermaid
sequenceDiagram
  participant U as User (Phone / Desktop)
  participant C as Hub Core (@anywhereai/core)
  participant S as Super Agent (Chief)
  participant N as Device Node (Mac / Linux / Win)
  participant A as Local CLI Agent (Claude / Codex / ACP)

  U->>C: "Have Claude Code on my Mac run the small cross experiment"
  C->>S: Deliver turn + live board & vault overview
  S->>C: MCP agent_send(mac-claude, task, done_criteria)
  C->>N: WSS node.session.open / send (check write lease)
  N->>A: Spawn supervised process & stream events
  A-->>N: Tool permission request (run_cross.sh, GPU ~40m)
  N-->>C: app_request (durable seq)
  C-->>U: Blocking push notification + Inbox / Chat card
  U->>C: POST /sessions/:id/answers (Approve + optional reply)
  C->>N: Forward idempotent decision
  N->>A: Resume execution & emit receipt
```

### 3. Always-On Source Monitoring & 3-Way Triage

```mermaid
flowchart LR
  IN["Cloud 24h / Local WeFlow / Bridges"] --> ING["Core Ingest API\n(Server-Side Scope Filter)"]
  ING --> WIN["Windowing\n(10m quiet / 50 msgs)"]
  WIN --> MON["Read-Only Monitor Bot\n(Isolated Worker Session)"]
  MON --> T1["doc_patch / todo\n→ L1/L2/L3 Policy → commit()"]
  MON --> T2["task_candidate\n→ Wake Chief → Execute or Proposal"]
  MON --> T3["window_skip\n→ Quietly archived"]
```

---

## Repository & Package Map

| Path | Package / Role | Description |
| --- | --- | --- |
| `packages/protocol/` | `@anywhereai/protocol` | Shared Zod wire contracts: handshake, durable event envelopes (`seq`), cursors, MCP, projects, adaptive commands/modes, error codes, redaction |
| `packages/docs/` | `@anywhereai/docs` | Shared Markdown engine: parsers, 5-layer validators, sharding, `AGENTS.md` guide chains, starter packs, Obsidian importer, RFC 5545 ICS/RRULE |
| `server/core/` | `@anywhereai/core` | Personal Hub server (TypeScript + Fastify + Postgres 16 / `pgvector`): auth & pairing, durable timeline & SSE replay, `commit()` pipeline, MCP registry & relay, cloud source connectors, calendar sync, Web Push, content-addressed attachments |
| `agents/` | `@anywhereai/agents` | Server-side agent runtime & `anywhere-bridge` plugin: mounts Hub MCP, injects ETag-cached live board & vault overview, enforces read-only Monitor Bot and scoped Project Bot policies |
| `node/` | `@anywhereai/node` | Device Node runtime: outbound WSS hub link, Claude SDK/CLI adapter, pooled Codex app-server, 28+ ACP CLI dialects, POSIX process supervisor, SSH relay transport, directory write leases, local WeFlow monitor, workspace files & PTY terminal |
| `web/` | `anywhereai-web` | Multi-platform UI (Vite + React 19 + TypeScript): Alabaster Atelier desktop/tablet/mobile SPA, Orca-inspired virtualized chat engine, LiveDoc editor, Inspector workbench, VAPID Web Push service worker |
| `desktop/` | `anywhereai-desktop` | Electron 44 desktop shell (macOS / Windows / Linux): slim titlebar, tray, global Quick Capture hotkey, OS keychain (`safeStorage`), bundled Device Node, embedded browser view |
| `mobile/` | Capacitor shell | Native Android & iOS companion wrapping `web/dist` with local scheduled notifications, native QR pairing, keyboard viewport handling, and deep links |
| `bridges/` | Zero-dependency CLI bridges | Standalone Node 24 bridges (`source-feed.mjs`, `weflow-bridge.mjs`) for headless or non-desktop setups |
| `ops/` | Self-hosting & release scripts | `install-server.sh`, `nginx-anywhereai.conf`, systemd units, `build-release.mjs`, analytics export |

---

## Security & Privacy Model

AnywhereAI is designed for **high autonomy with high human control**:

### Device & Execution Boundaries
- **Outbound-Only Connections**: Desktop nodes connect out to your Hub over HTTPS/WSS with hashed single-device tokens. Revoking a device immediately terminates its socket.
- **No Arbitrary Remote Exec**: The Hub cannot push arbitrary shell commands to a device; nodes expose an explicit capability manifest and enforce directory-level single-writer leases.
- **Per-Agent × Device Permission Matrix**: Configure independent `read`, `act`, or `control` tiers for every `(agent, device)` pair, backed by mandatory confirmation cards for sensitive operations.
- **Never Auto-Approve User Questions or External Effects**: Agent questions, outgoing emails, destructive actions, and foreground computer control always require explicit human confirmation bound to the concrete payload.

### Document & Knowledge Isolation
- **Read-Before-Write Guide Enforcement (`E_GUIDE_UNREAD`)**: Agents cannot modify governed folders unless they have read the up-to-date `AGENTS.md` guide chain (verified by content hash).
- **Protected System & Private Zones**: `system/AGENTS.md` is permanently immutable to autonomous extractors; documents under `sealed/` (including migrated `_private/` Obsidian folders) have `agent_access = 'none'` and are excluded from agent search, global search, and weekly digests.
- **Human Todo Ownership (`E_AGENT_TODO_DONE`)**: Untrusted agents cannot silently check off your uncompleted human todos.
- **4-Layer Read-Only Monitor Isolation**: The background Monitor Bot is locked read-only via tool allowlists, `read-only` sandbox mode, `tools/pre-execute` hard gating, and a fail-closed 6-tool MCP whitelist.

### Secrets & Transport Hardening
- **AES-256-GCM SecretVault**: All OAuth2 tokens, IMAP app passwords, MCP credentials, and connector secrets are encrypted at rest in Postgres using random IVs and authentication tags.
- **Zero Browser Token Exposure**: OAuth2 PKCE flows exchange codes server-side and return only short-lived opaque claim tokens; Desktop stores client tokens in the OS Keychain via Electron `safeStorage`.
- **SSRF & Content Protections**: Web Push endpoints, MCP HTTP servers, external calendar URLs, and local WeFlow connectors enforce strict SSRF/loopback guards; uploaded attachments are SHA-256 content-addressed and served with `nosniff` and strict CSP headers.
