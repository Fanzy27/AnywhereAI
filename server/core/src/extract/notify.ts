/**
 * Wake-up notifications of the extraction pipeline. Own work.
 * A task candidate is handed to Anywhere (the Super Agent) and wakes it so that Anywhere reads relevant Vault
 * documents for full context first, then decides whether to add a todo, execute it directly, or propose delegating
 * it to another agent.
 */
import type { Candidate } from '@anywhereai/protocol'
import type { ChiefEvents } from '../chief/events.ts'

/** Emit one `task_candidate` wake event (batched by the bridge, deduped by candidate id on the consumer side). */
export function emitTaskCandidate(events: ChiefEvents | undefined, candidate: Candidate, sourceName?: string): void {
  if (events === undefined) return
  const payload = (candidate.payload ?? {}) as { goal?: unknown }
  const goal = typeof payload.goal === 'string' && payload.goal.trim() !== '' && payload.goal.trim() !== candidate.title.trim()
    ? `；目标：${payload.goal.trim().slice(0, 120)}`
    : ''
  const src = sourceName === undefined ? '' : `（来源：${sourceName}）`
  const summary = [
    `监控员提交任务候选 ${candidate.id}「${candidate.title}」${src}${goal}。`,
    '请调用 candidates_pending 一次看完当前所有待处理候选与证据（若该候选已处理或列表为空，简短带过勿重复展开；必要时用 source_query 补看前后消息）；',
    '【决策前必须先查文档库】用原生 read/glob/grep 查阅 memory.md 及相关项目、人物、知识、日记与待办文档（如 inbox/tasks、projects/、people/、knowledge/），核实是否与用户相关、已有进度及是否重复；',
    '再决定：加入待办（candidate_to_todo(..., apply=true) 或写待办文档后 candidate_resolve(outcome="todo")）、自己安全可逆地直接执行（含复杂知识/文档沉淀，完成后 candidate_resolve(outcome="done", doc_path?)）、高风险/需派其他 Agent 则 proposal_create、无关噪声/已处理则 candidate_resolve(outcome="dismissed") 并保持回复极简。',
  ].join('').slice(0, 1_000)
  events.emit({
    kind: 'task_candidate',
    summary,
    details: { candidateId: candidate.id, sourceId: candidate.sourceId, kind: candidate.kind, confidence: candidate.confidence },
  })
}
