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

`npm run dev` prints a generated admin token to stdout (or uses `AA_ADMIN_TOKEN`). Use it as `Authorization: Bearer <token>` on the client API. Production uses the first-run setup below.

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
| `AA_MAINT_INTERVAL_MS` | `3600000` | Period of the slow maintenance jobs (raw prune, pairing codes, idempotency keys); they also run once at boot. |
| `AA_TICKET_SWEEP_MS` | `60000` | Expired SSE stream-ticket sweep. |
| `AA_RAW_RETENTION_DAYS` | `30` | `event_raw` retention. |
| `AA_IDEMPOTENCY_TTL_HOURS` | `48` | `idempotency_keys` retention. |
| `AA_PAIRING_RETENTION_HOURS` | `24` | Keep expired pairing codes this long (audit window) before deleting. |
| `AA_SETUP_MAX_FAILURES` / `AA_SETUP_LOCK_SEC` | `5` / `900` | Wrong setup-token attempts per IP (4x globally) before an `E_RATE_LIMITED` lockout for this long. |
| `AA_LEDGER_TTL_DAYS` | `7` | Finished `answer_ledger` / `deliveries` / Chief `tool_requests` rows older than this are deleted by the `ledgers` maintenance job. |
| `AA_DIGEST_OFFLINE_DEGRADED_MIN` | `10` | Digest freshness becomes `degraded` after the device was offline this long. |
| `AA_CHIEF_DEFAULT_TIER` | `act` | Chief permission tier of a device without an explicit tier (`none`/`read`/`act`; set per device with `PUT /devices/:id/chief-tier`). |
| `AA_CHIEF_MAX_INFLIGHT` / `AA_CHIEF_ASK_PER_HOUR` / `AA_CHIEF_CALLS_PER_MIN` | `8` / `30` / `120` | Chief budgets: unanswered dispatches, `agent_ask` per hour, tool calls per minute per token. |
| `AA_CHIEF_STUCK_MIN` | `15` | A running session silent this long raises an `agent_stuck` event. |
| `AA_CHIEF_BOARD_CHARS` | `2500` | Cap of the per-turn Chief board. |
| `AA_PGVECTOR` | `0` | `1` = apply the conditional pgvector migration (see below). |

Empty-string env values are treated as unset (docker compose passes unset `${VAR:-}` as `""`).

## API surface (`/api/v1`)

| Method | Path | Auth | What |
|---|---|---|---|
| GET | `/healthz` | none | liveness |
| GET | `/api/v1/metrics` | client | online devices, event backlog, slow consumers |
| GET | `/api/v1/setup` | none | `{needsSetup}` |
| POST | `/api/v1/setup` | setup token | first-run: `{setupToken}` -> `{adminToken}` (once) |
| POST | `/api/v1/sessions` | client | open a session on a device (`{deviceId, agentId, cwd, writes}`); write sessions take the device lease first |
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

## First-run setup

If no admin exists (no stored admin and `AA_ADMIN_TOKEN` unset), boot mints a one-time **setup token** and prints it **once** to the server log
(`FIRST-RUN SETUP: ... aas_...`; written to stderr even at `AA_LOG_LEVEL=silent`). Only its SHA-256 is stored (`setup_tokens`); the raw value is kept
nowhere, so a restart before setup completes issues a new token and invalidates the old one. Then:

```bash
curl -sX POST http://127.0.0.1:8787/api/v1/setup -H 'content-type: application/json' -d '{"setupToken":"aas_..."}'
# -> {"adminToken":"aaa_..."}   shown once; stored hashed in admin_credentials
```

The setup token is single use (atomic `UPDATE ... WHERE used_at IS NULL`), the endpoint closes once an admin exists (`409`), and wrong attempts are rate
limited per IP and globally with a lockout (`AA_SETUP_MAX_FAILURES`, `AA_SETUP_LOCK_SEC`). `AA_ADMIN_TOKEN` still works (dev / pre-provisioned deployments)
and suppresses the setup flow. The admin token is never logged. The lockout is in memory (a restart resets it, and also rotates the token).

## Write leases (hub <-> device)

`POST /api/v1/sessions` with `writes:true` calls **`node.lease.acquire` on the device first**; the device is the final arbiter. A refusal becomes
`E_WRITE_LEASE_TAKEN` (409) with the device's `details.holder` passed through, and **no session is created**. A device that does not answer in time gives
`E_OUTCOME_UNKNOWN` (502; never auto-retried; a best-effort `node.lease.release` is sent so a half-granted lease does not linger); an offline device gives
`E_DEVICE_OFFLINE`. If `node.session.open` then fails the lease is released again. The hub's `leases` rows are only a **mirror**: when the device granted a
lease, a stale conflicting mirror row is closed (`release_reason='reconciled'`) instead of blocking. `stop` and `archive` call `node.lease.release` (device
first), then update the mirror.

## Maintenance

Registered at boot (`src/maint/timers.ts`, started by `bootCore`) and cleared by `core.stop()`: `pruneRaw`, expired pairing codes, `idempotency_keys`
cleanup (period `AA_MAINT_INTERVAL_MS`) and expired SSE stream tickets (`AA_TICKET_SWEEP_MS`). Timers are `unref`'d, a job never overlaps itself, and a
failing job is logged and retried on the next tick.

## Compose / pgvector

`compose.example.yaml` runs `pgvector/pgvector:pg16` + core; every setting comes from env (`.env` next to the compose file). Volumes follow
`docs/backend/data-locations.md` (`<AA_DATA_HOST_DIR>/{pg,files,keys,backup}`). Minimum `.env`:

```
AA_PG_PASSWORD=<choose one>
# optional: AA_DATA_HOST_DIR=/srv/anywhereai  AA_PORT=8787  AA_PGVECTOR=1
```

`AA_PGVECTOR=1` applies migration `0005_digest_embedding_pgvector.sql` (`CREATE EXTENSION vector` + a nullable, dimension-less
`session_digest_entry.embedding vector`). Files ending in `_pgvector.sql` are *conditional*: with the flag off they are skipped and **not recorded** in
`schema_migrations`, so turning the flag on later applies them. **Verified:** flag off on embedded PG16 (extension and column absent); flag on against a
server without the extension fails with a clear error and records nothing. **Not verified:** the flag-on success path (embedded PG has no pgvector; no Docker
here) and `compose.example.yaml` itself (never run; it also references a `server/core/Dockerfile` that does not exist yet).

## Architecture

See `platform/docs/backend/architecture.md` for the full design. This package implements Task B (§3 decisions 1, 2, 8):

- **DB**: plain SQL migrations (`migrations/NNNN_*.sql`) + a tiny runner with checksum drift detection. Schema: `devices`, `device_tokens` (hash only), `pairing_codes` (hashed, single-use, TTL), `sessions`, `session_events` (hub-assigned `seq`, dedup by source triple), `event_raw` (30-day retention), `session_digest_head/_entry` (reserved), `leases`, `audit_log`, `deliveries`, `idempotency_keys`, `admin_credentials`, `setup_tokens`.
- **Auth**: SHA-256-hashed tokens + constant-time compare; failure-counting rate limiter with lock-out (per-IP + global); revocation notifies the link layer and kills the socket with `node.auth.revoked`.
- **Timeline store**: `seq` assigned inside the append transaction while holding the session row lock (`FOR UPDATE`) → gapless and strictly monotonic per session; `last_seq` updated in the same transaction (durable before visible). Reads (snapshot / events.after / history) run in `REPEATABLE READ READ ONLY` so the `asOfSeq` watermark and the rows agree.
- **WebSocket link**: one socket per device; hub→device `node.*` calls with per-method timeouts; side-effecting calls that lose their connection return `E_OUTCOME_UNKNOWN` (never auto-retried). Idempotency replay by key.
- **Fan-out**: 33 ms same-item coalescing (text_delta / tool_call_input_delta / tool_call_progress only); barriers (meta/queue/reset) flush pending first; slow consumer disconnect → recover via cursor (no lossy broadcast).

## Sources

All code here is **self-written** (TS). The recovery semantics (cursor `seq:N`, `snapshotRequired` reasons, history pagination never advancing the live cursor) are reimplemented from the Agents-Anywhere design docs (`docs/api/realtime.md`, `docs/session-cache.md`, Apache-2.0) and the deepseek-harness session-projection notes, not copied from its Python server. Wire types and validation come from `@anywhereai/protocol`. See `platform/NOTICE`.


## Session digest and the Chief surface (super-agent-tools.md)

| Method | Path | Auth | What |
|---|---|---|---|
| GET | `/api/v1/digest?session=&agent=&device=&cwd=&task=&q=&state=&since=&limit=&detail=` | client | digest heads (+ last entries); `q` = full-text search (tokenizer hook + substring fallback); each head carries `freshness` (fresh/stale/degraded) |
| GET | `/api/v1/sessions/:id/digest?limit=&beforeTurn=` | client | one session: head + entries (full text, newest first) |
| DELETE | `/api/v1/sessions/:id/digest` | write | forget the session digest |
| GET | `/api/v1/ledger?session=&actor=&tool=&kind=&since=&before=` | client | message ledger (who told whom what), append-only |
| PUT/GET | `/api/v1/devices/:id/chief-tier` | full / client | permission tier the Chief has on a device |
| POST | `/api/v1/mcp` | agent token or admin | MCP (JSON-RPC over HTTP, stateless): `agent_list agent_sessions agent_digest agent_send agent_ask agent_transcript agent_stop session_open session_resume session_archive task_create task_update task_list task_accept chief_board` |
| GET | `/api/v1/chief/board` | agent token or admin | the <=2,500 char context board (`hash` changes only when content changes) |
| GET | `/api/v1/chief/events` | agent token or admin | wake-up feed, SSE (`Last-Event-ID` / `?after=`) or `?wait=false` JSON; kinds: turn_done, task_review/failed/done, approval_waiting, agent_stuck, device_offline/online |

- Agent token: `POST /api/v1/pairing {"role":"client","agent":true}` (admin / full scope), then `POST /pair`. It is a `client` token with scope `read` and the `agent_scope` flag: `AuthService.authenticate()` refuses it everywhere except endpoints that pass `allowAgent` (the MCP and `/chief/*` routes), so it cannot approve proposals, write documents, pair devices, answer approvals or change tiers.
- Digest capture runs after commit on `turn_ended` (root agent only), one entry per (session, turn); `private`/`sensitive` sessions keep metadata only. `core.digest.push` from a device is deduped by (session, turn). Summarisation is pluggable (`Summarizer`, default truncation, no network).
- MCP is a minimal in-tree implementation (see `src/chief/mcp.ts` for why `@modelcontextprotocol/sdk` was not taken).
