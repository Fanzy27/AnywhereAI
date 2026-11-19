/**
 * doc_written -> session timeline. Own work. docs/ does not import hub/: this adapter only needs the two store methods below (SessionStore satisfies them),
 * so the document pipeline stays decoupled and the event takes the SAME append path as every other event (durable seq, post-commit fan-out, catch-up).
 * A commit whose session label is not a known hub session (UI commits use labels like "ui" / "system") has no timeline: skipped, not an error.
 */
import type { SessionEventDraft } from '@anywhereai/protocol'
import type { DocEventSink } from './types.ts'

export interface TimelineStore {
  getRow(id: string): Promise<unknown | undefined>
  append(deviceId: string | null, sessionId: string, drafts: SessionEventDraft[]): Promise<unknown>
}

export function timelineSink(store: TimelineStore, now: () => number = Date.now): DocEventSink {
  return async (e) => {
    if ((await store.getRow(e.sessionId)) === undefined) return
    const draft = {
      kind: 'doc_written', sessionId: e.sessionId, agentPath: [], receivedAt: now(),
      path: e.path, revision: e.revision, changesetId: e.changesetId, change: e.change, session: e.session,
    } as unknown as SessionEventDraft
    await store.append(null, e.sessionId, [draft])          // hub-generated: no `source`, never de-duplicated, gets the next seq under the session lock
  }
}
