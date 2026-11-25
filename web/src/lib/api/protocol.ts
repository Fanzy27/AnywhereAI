/**
 * Single entry to `@anywhereai/protocol` for the web app (same approach as the @anywhereai/docs shims: a relative path into
 * packages/protocol/src, so `npm install && npm run build` in web/ needs no workspace link). `zod` — the protocol's only runtime
 * dependency — is a direct, exact-pinned dependency of web/ and is pinned for those sources via `resolve.alias` (vite.config.ts) and
 * `paths` (tsconfig.json), so it works even when platform/node_modules does not exist.
 *
 * The runtime part is loaded lazily (`loadProtocol()`): in demo mode the zod chunk is never fetched. Types are free (type-only imports).
 */
export type {
  StreamMsg, SessionEvent, SessionMeta, SessionState, SnapshotResponse, EventsAfterResponse, SessionQueueState, DeliverResult, ErrorObject, AgentDecl, Presence,
} from '../../../../packages/protocol/src/index.ts'
export type { AgentEvent as ProtocolAgentEvent } from '../../../../packages/protocol/src/agent-event.ts'

type Index = typeof import('../../../../packages/protocol/src/index.ts')
type Bridge = typeof import('../../../../packages/protocol/src/web-bridge.ts')
export interface Protocol {
  StreamMsgSchema: Index['StreamMsgSchema']
  SnapshotResponseSchema: Index['SnapshotResponseSchema']
  EventsAfterResponseSchema: Index['EventsAfterResponseSchema']
  HistoryResponseSchema: Index['HistoryResponseSchema']
  createAgentEventProjector: Bridge['createAgentEventProjector']
  toAgentEvents: Bridge['toAgentEvents']
}
let p: Promise<Protocol> | undefined
export function loadProtocol(): Promise<Protocol> {
  p ??= Promise.all([import('../../../../packages/protocol/src/index.ts'), import('../../../../packages/protocol/src/web-bridge.ts')]).then(([i, b]) => ({
    StreamMsgSchema: i.StreamMsgSchema, SnapshotResponseSchema: i.SnapshotResponseSchema, EventsAfterResponseSchema: i.EventsAfterResponseSchema, HistoryResponseSchema: i.HistoryResponseSchema,
    createAgentEventProjector: b.createAgentEventProjector, toAgentEvents: b.toAgentEvents,
  }))
  return p
}
