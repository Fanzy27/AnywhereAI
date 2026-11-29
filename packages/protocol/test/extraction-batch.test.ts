import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CandidateBatchDecision,
  CandidateBatchItemResult,
  CandidateBatchDecideResponse,
  PolicyZone,
  TaskDraft,
  TaskUrgency,
} from '../src/index.ts'

test('CandidateBatchDecision defaults and bounds', () => {
  const ok = CandidateBatchDecision.parse({ ids: ['cand_1', 'cand_2'], action: 'approve' })
  assert.deepEqual(ok, {
    ids: ['cand_1', 'cand_2'],
    action: 'approve',
    allowDocPatchAppend: false,
    rebaseStaleTodos: false,
  })

  const withOpts = CandidateBatchDecision.parse({
    ids: ['cand_1'],
    action: 'reject',
    reason: 'noise',
    allowDocPatchAppend: true,
    rebaseStaleTodos: true,
  })
  assert.equal(withOpts.action, 'reject')
  assert.equal(withOpts.reason, 'noise')
  assert.equal(withOpts.allowDocPatchAppend, true)
  assert.equal(withOpts.rebaseStaleTodos, true)

  // Empty ids rejected
  assert.equal(CandidateBatchDecision.safeParse({ ids: [], action: 'approve' }).success, false)
  // >25 ids rejected
  const tooMany = Array.from({ length: 26 }, (_, i) => `cand_${i}`)
  assert.equal(CandidateBatchDecision.safeParse({ ids: tooMany, action: 'approve' }).success, false)
  // Exactly 25 ids allowed
  assert.equal(CandidateBatchDecision.safeParse({ ids: tooMany.slice(0, 25), action: 'approve' }).success, true)
  // Invalid action rejected
  assert.equal(CandidateBatchDecision.safeParse({ ids: ['cand_1'], action: 'defer' }).success, false)
  // Extra unknown field rejected (.strict())
  assert.equal(CandidateBatchDecision.safeParse({ ids: ['cand_1'], action: 'approve', extra: 1 }).success, false)
})

test('CandidateBatchItemResult and CandidateBatchDecideResponse round-trip', () => {
  const item1 = CandidateBatchItemResult.parse({
    id: 'cand_1',
    ok: true,
    status: 'applied',
    kind: 'todo',
    changesetId: 'cs_1',
    targetPath: 'inbox/tasks',
  })
  const item2 = CandidateBatchItemResult.parse({
    id: 'cand_2',
    ok: false,
    status: 'failed',
    kind: 'task',
    error: { code: 'E_CANDIDATE_TARGET', message: 'task not allowed' },
  })
  const resp = CandidateBatchDecideResponse.parse({
    ok: false,
    action: 'approve',
    total: 2,
    succeededCount: 1,
    failedCount: 1,
    results: [item1, item2],
  })
  assert.equal(resp.total, 2)
  assert.equal(resp.results[0]?.changesetId, 'cs_1')
  assert.equal(resp.results[1]?.error?.code, 'E_CANDIDATE_TARGET')
})

test('TaskDraft supports urgency and project while remaining strict', () => {
  const base = {
    kind: 'task' as const,
    title: 'SEV-1 API outage',
    confidence: 0.95,
    evidence: [{ sourceId: 'src_1', externalId: 'ev_1', quote: 'prod API down' }],
    goal: 'Mitigate prod outage',
    doneWhen: ['Error rate < 0.1%'],
  }
  const defaulted = TaskDraft.parse(base)
  assert.equal(defaulted.urgency, 'normal')
  assert.equal(defaulted.project, undefined)

  const urgent = TaskDraft.parse({ ...base, urgency: 'critical', project: 'proj_payments' })
  assert.equal(urgent.urgency, 'critical')
  assert.equal(urgent.project, 'proj_payments')

  assert.equal(TaskUrgency.safeParse('urgent').success, true)
  assert.equal(TaskUrgency.safeParse('p0').success, false)
  assert.equal(TaskDraft.safeParse({ ...base, unknownField: 1 }).success, false)
})

test('PolicyZone includes calendar and areas alongside existing zones', () => {
  for (const z of ['journal', 'knowledge', 'inbox', 'project', 'people', 'calendar', 'areas', 'other', 'any']) {
    assert.equal(PolicyZone.safeParse(z).success, true, `expected zone ${z} to parse`)
  }
  assert.equal(PolicyZone.safeParse('sealed').success, false)
})
