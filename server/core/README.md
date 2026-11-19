# @anywhereai/core

AnywhereAI hub: devices, sessions, and the durable timeline store, plus the WebSocket device link and a client REST + SSE API.

## Stack

- **TypeScript** (Node ≥ 24.9, strict, Zod validation at every wire boundary).
- **Fastify** + `@fastify/websocket` (REST + SSE + device WS).
- **PostgreSQL 16** in production; **embedded-postgres** (MIT, real PG16 binaries) for dev/test — same migrations, same SQL, real row locks and `LISTEN/NOTIFY`.
- **pino** structured logs with secret redaction (the protocol `redact()` runs on every logged object).

## Quick start (dev)

```bash
# from the repo root, with the Node 24 shim on PATH
PATH=$PWD/data/spike/dsh-host/node24/node_modules/.bin:$PATH
npm install -w @anywhereai/core
npm run dev -w @anywhereai/core   # boots embedded PG16 in a temp dir + the HTTP/WS server on :8787
```

The first run prints an admin token to stdout. Use it as `Authorization: Bearer <token>` on the client API.

## Tests

```bash
npm test -w @anywhereai/core      # node:test, boots one embedded PG16 for the whole run
npm run bench -w @anywhereai/core # 20k events / 50 sessions load test
```

## Config (env)

| Var | Default | Notes |
|---|---|---|
| `AA_DATA_DIR` | — (required) | Must be absolute; rejected if inside `~/.dsh`, `~/.claude`, `~/.codex` or a disk root. |
| `AA_DB_URL` | embedded PG in `$AA_DATA_DIR/pg` | Set to a real Postgres URL in production. |
| `AA_HOST` / `AA_PORT` | `127.0.0.1` / `8787` | |
| `AA_ADMIN_TOKEN` | generated in dev | Client API admin token; ≥24 chars. |
| `AA_LOG_LEVEL` | `info` | pino level. |
| `AA_HEARTBEAT_MS` | `20000` | Device link ping interval. |
| `AA_RPC_TIMEOUT_MS` | `30000` | Hub→device call timeout. |
| `AA_MAX_FRAME_BYTES` | `1048576` | Per-WS-frame byte cap. |
| `AA_PAIRING_TTL_SEC` | `600` | Pairing code lifetime. |
| `AA_CATCHUP_MAX_EVENTS` | `50000` | Above this gap, `events.after` returns `snapshotRequired`. |
| `AA_COALESCE_MS` | `33` | Same-item SSE coalescing window. |
| `AA_STREAM_MAX_BACKLOG` | `1048576` | SSE subscriber byte backlog cap (slow consumer cut). |

## API surface (`/api/v1`)

| Method | Path | Auth | What |
|---|---|---|---|
| GET | `/healthz` | none | liveness |
| GET | `/api/v1/metrics` | client | online devices, event backlog, slow consumers |
| POST | `/api/v1/pair` | none (rate-limited) | exchange a pairing code for a device token |
| POST | `/api/v1/pairing` | client | create a pairing code |
| GET | `/api/v1/devices` | client | list devices (with online/presence/agents) |
| POST | `/api/v1/devices/:id/revoke` | client | revoke a device (kills live sockets) |
| GET | `/api/v1/agents` | client | list agents across all devices |
| GET | `/api/v1/sessions` | client | list sessions (filter by device/agent/state) |
| GET | `/api/v1/sessions/:id/snapshot` | client | snapshot + `asOfSeq` watermark |
| GET | `/api/v1/sessions/:id/events?after=seq:N` | client | catch-up |
| GET | `/api/v1/sessions/:id/history?beforeOrderSeq=N` | client | backward history (never moves the live cursor) |
| POST | `/api/v1/sessions/:id/messages` | client | send a message → `deliver` to device |
| POST | `/api/v1/sessions/:id/stop` | client | stop a session |
| POST | `/api/v1/sessions/:id/archive` | client | archive a session |
| POST | `/api/v1/stream-ticket` | client | one-shot SSE ticket (browsers can't set headers) |
| GET | `/api/v1/sessions/:id/stream` | client/ticket | SSE live stream (resume via `?after=` or `Last-Event-ID`) |
| WS | `/api/v1/link` | device token | device link (bidirectional RPC) |

## Architecture

See `platform/docs/backend/architecture.md` for the full design. This package implements Task B (§3 decisions 1, 2, 8):

- **DB**: plain SQL migrations (`migrations/NNNN_*.sql`) + a tiny runner with checksum drift detection. Schema: `devices`, `device_tokens` (hash only), `pairing_codes` (hashed, single-use, TTL), `sessions`, `session_events` (hub-assigned `seq`, dedup by source triple), `event_raw` (30-day retention), `session_digest_head/_entry` (reserved), `leases`, `audit_log`, `deliveries`, `idempotency_keys`.
- **Auth**: SHA-256-hashed tokens + constant-time compare; failure-counting rate limiter with lock-out (per-IP + global); revocation notifies the link layer and kills the socket with `node.auth.revoked`.
- **Timeline store**: `seq` assigned inside the append transaction while holding the session row lock (`FOR UPDATE`) → gapless and strictly monotonic per session; `last_seq` updated in the same transaction (durable before visible). Reads (snapshot / events.after / history) run in `REPEATABLE READ READ ONLY` so the `asOfSeq` watermark and the rows agree.
- **WebSocket link**: one socket per device; hub→device `node.*` calls with per-method timeouts; side-effecting calls that lose their connection return `E_OUTCOME_UNKNOWN` (never auto-retried). Idempotency replay by key.
- **Fan-out**: 33 ms same-item coalescing (text_delta / tool_call_input_delta / tool_call_progress only); barriers (meta/queue/reset) flush pending first; slow consumer disconnect → recover via cursor (no lossy broadcast).

## Sources

All code here is **self-written** (TS). The recovery semantics (cursor `seq:N`, `snapshotRequired` reasons, history pagination never advancing the live cursor) are reimplemented from the Agents-Anywhere design docs (`docs/api/realtime.md`, `docs/session-cache.md`, Apache-2.0) and the deepseek-harness session-projection notes, not copied from its Python server. Wire types and validation come from `@anywhereai/protocol`. See `platform/NOTICE`.
