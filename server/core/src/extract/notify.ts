/**
 * Wake-up notifications of the extraction pipeline. Own work.
 * A task candidate is not auto-assessed any more: the monitor hands it to Anywhere and wakes it so that
 * Anywhere itself decides between "assign an agent" (proposal_create) and "add to my todo" (candidate_to_todo).
 */
import type { Candidate } from '@anywhereai/protocol'
import type { ChiefEvents } from '../chief/events.ts'

/** Emit one `task_candidate` wake event (batched by the bridge, deduped by candidate id on the consumer side). */
export function emitTaskCandidate(events: ChiefEvents | undefined, candidate: Candidate, sourceName?: string): void {
  if (events === undefined) return
  events.emit({
    kind: 'task_candidate',
    summary: `监控员发现任务候选 ${candidate.id}「${candidate.title}」${sourceName === undefined ? '' : `（来源：${sourceName}）`}；请用 candidates_pending 查看，然后 proposal_create（派 Agent）或 candidate_to_todo（加入待办）`.slice(0, 1_000),
    details: { candidateId: candidate.id, sourceId: candidate.sourceId, kind: candidate.kind, confidence: candidate.confidence },
  })
}
