import test from 'node:test'
import assert from 'node:assert/strict'
import {
  AcceptanceFileLinkSchema,
  AcceptanceImageSchema,
  AcceptanceSchema,
  AcceptanceUrlLinkSchema,
  CandidateBatchDecision,
  CandidateBatchItemResult,
  CandidateBatchDecideResponse,
  PolicyZone,
  TaskDraft,
  TaskUrgency,
  isSourceCodeFilePath,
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

test('Acceptance artifacts schemas (files, links, images) and source-code classifier', () => {
  const file = AcceptanceFileLinkSchema.parse({
    deviceId: 'dev_mac',
    deviceName: 'Mac Studio',
    path: '/Users/dev/reports/q3.md',
    title: 'Q3 Report',
    description: 'Generated report outside Vault',
  })
  assert.equal(file.deviceId, 'dev_mac')
  assert.equal(AcceptanceFileLinkSchema.safeParse({ deviceId: 'dev_mac', path: '' }).success, false)

  const link = AcceptanceUrlLinkSchema.parse({
    url: 'http://localhost:3000/dashboard',
    title: 'Local preview',
  })
  assert.equal(link.url, 'http://localhost:3000/dashboard')

  assert.equal(AcceptanceImageSchema.safeParse({ deviceId: 'dev_mac', path: '/tmp/shot.png', caption: 'Home' }).success, true)
  assert.equal(AcceptanceImageSchema.safeParse({ attachmentId: 'att_123' }).success, true)
  assert.equal(AcceptanceImageSchema.safeParse({ url: 'https://example.com/chart.png' }).success, true)
  assert.equal(AcceptanceImageSchema.safeParse({ caption: 'missing source' }).success, false)

  const acc = AcceptanceSchema.parse({
    id: 'acc_1',
    status: 'pending',
    title: 'Deliverables ready',
    files: [file],
    links: [link],
    images: [{ deviceId: 'dev_mac', path: '/tmp/shot.png' }],
    createdAt: 1_700_000_000_000,
  })
  assert.equal(acc.files?.length, 1)
  assert.equal(acc.links?.length, 1)
  assert.equal(acc.images?.length, 1)

  // Source code files are flagged as non-recommended; user-facing deliverables are not
  for (const codePath of ['/repo/src/app.ts', '/repo/main.py', '/repo/server.go', '/repo/Dockerfile', '/repo/styles.css']) {
    assert.equal(isSourceCodeFilePath(codePath), true, `expected code file: ${codePath}`)
  }
  for (const deliverable of ['/out/report.md', '/out/export.csv', '/out/deck.pdf', '/out/preview.html', '/out/shot.png', '/out/data.xlsx', '/out/analysis.ipynb']) {
    assert.equal(isSourceCodeFilePath(deliverable), false, `expected deliverable: ${deliverable}`)
  }
})
