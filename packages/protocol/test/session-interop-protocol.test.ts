import test from 'node:test'
import assert from 'node:assert/strict'
import {
  METHODS,
  SessionDiscoverParamsSchema,
  SessionDiscoverResultSchema,
  SessionImportHistoryParamsSchema,
  SessionImportHistoryResultSchema,
  SessionConfigureParamsSchema,
} from '../src/index.ts'

test('protocol registers node.session.discover and node.session.import_history with read-only metadata', () => {
  assert.equal(METHODS['node.session.discover'].direction, 'hub_to_device')
  assert.equal(METHODS['node.session.discover'].sideEffects, false)
  assert.equal(METHODS['node.session.import_history'].direction, 'hub_to_device')
  assert.equal(METHODS['node.session.import_history'].sideEffects, false)
})

test('SessionDiscoverParamsSchema & SessionDiscoverResultSchema validate external sessions', () => {
  const params = SessionDiscoverParamsSchema.parse({ agentId: 'codex', query: 'refactor' })
  assert.equal(params.limit, 50)
  const bigParams = SessionDiscoverParamsSchema.parse({ limit: 500 })
  assert.equal(bigParams.limit, 500)
  const result = SessionDiscoverResultSchema.parse({
    total: 320,
    sessions: [
      {
        agentId: 'codex',
        engine: 'codex',
        engineRef: 'thr_123',
        title: 'Refactor auth',
        cwd: '/Users/dev/project',
        sourceStore: 'codex-desktop',
        sourceLabel: 'Codex Desktop (~/.codex)',
        canImportHistory: true,
      },
    ],
  })
  assert.equal(result.sessions.length, 1)
  assert.equal(result.total, 320)
  assert.equal(result.sessions[0]!.sourceStore, 'codex-desktop')
})

test('SessionImportHistoryParamsSchema & ResultSchema enforce source envelope and paging', () => {
  const params = SessionImportHistoryParamsSchema.parse({
    agentId: 'claude',
    engineRef: 'ses-abc',
    sessionId: 'ses_12345678',
  })
  assert.equal(params.maxEvents, 300)
  assert.equal(params.maxBytes, 550_000)

  const res = SessionImportHistoryResultSchema.parse({
    title: 'Imported chat',
    cwd: '/tmp/work',
    events: [
      {
        kind: 'user_message',
        input: 'hello',
        evidence: 'conversation',
        sessionId: 'ses_12345678',
        agentPath: [],
        receivedAt: Date.now(),
        source: { streamId: 'import:ses-abc', seq: 0, index: 0 },
      },
    ],
    nextSourceSeq: 0,
    hasMore: false,
    truncated: false,
    mirroredForResume: true,
  })
  assert.equal(res.events.length, 1)
  assert.equal(res.mirroredForResume, true)

  // Missing `source` must fail validation
  assert.throws(() =>
    SessionImportHistoryResultSchema.parse({
      events: [
        {
          kind: 'user_message',
          input: 'hello',
          evidence: 'conversation',
          sessionId: 'ses_12345678',
          agentPath: [],
          receivedAt: Date.now(),
        },
      ],
      nextSourceSeq: 0,
      hasMore: false,
      truncated: false,
    }),
  )
})

test('SessionConfigureParamsSchema accepts optional title for native writeback', () => {
  const parsed = SessionConfigureParamsSchema.parse({ sessionId: 'ses_12345678', title: 'Renamed title' })
  assert.equal(parsed.title, 'Renamed title')
})
