# @anywhereai/protocol

The wire protocol of AnywhereAI: Zod schemas are the single source of truth for types, error codes, version handshake,
the device ⇄ hub frame envelope, the durable session event model and the mappers from OAR / the web `AgentEvent`.
Isomorphic (browser + Node ≥ 24.9), ESM, one runtime dependency (`zod`).

```
npm run build -w @anywhereai/protocol     # tsc → dist/
npm test -w @anywhereai/protocol          # node:test on the TypeScript sources (Node ≥ 24)
UPDATE_GOLDEN=1 npm test -w @anywhereai/protocol   # regenerate fromOar golden files; review the diff
```

| File | What |
|---|---|
| `version.ts` | `PROTOCOL_VERSION`, `negotiateVersion`, `negotiateFeatures`, the compatibility rules (add-only; unknown fields/kinds ignored) |
| `errors.ts`, `failure.ts` | stable error codes (http status + retryable), failure classes for failed turns |
| `frames.ts`, `codec.ts`, `methods.ts` | request / response / notification frames, `decodeFrame` (size limit, JSON, schema), method catalogue (`core.*` device→hub, `node.*` hub→device) |
| `handshake.ts`, `node-hello.ts` | pairing code → device token, `core.hello`, the `NodeHello` declaration |
| `events.ts`, `session.ts` | durable event envelope `{sessionId, agentPath[], seq, receivedAt, source}` and all event kinds, session meta |
| `oar.ts` | `fromOar()` / `fromOarRecord()`: pure, lossless mapping from OAR events/records (structural types, no `@botiverse/oar`) |
| `agent-event.ts`, `web-bridge.ts` | `AgentEvent` v2 (superset of the web type), `createAgentEventProjector()` / `toAgentEvents()`, `fromAgentEvent()` |
| `deliver.ts`, `lease.ts`, `digest.ts`, `task.ts`, `recovery.ts` | queue/deliver, write lease, digest ledger, task, `events.after` / snapshot / history |
| `redact.ts`, `limits.ts` | log hygiene (tokens never logged), size limits |

Usage:

```ts
import { decodeFrame, parseRequest, negotiateVersion, ProtocolError } from '@anywhereai/protocol'
import { fromOar } from '@anywhereai/protocol/oar'
import { toAgentEvents } from '@anywhereai/protocol/web'
```

Sources and licences of adapted material are listed in `platform/NOTICE`.
