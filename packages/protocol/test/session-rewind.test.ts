import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  METHODS,
  SessionMetaSchema,
  SessionRewindParamsSchema,
  SessionRewindResultSchema,
  StreamMsgSchema,
  EventsAfterRequestSchema,
} from '../src/index.ts'

describe('protocol session rewind schemas', () => {
  test('registers node.session.rewind as a hub_to_device side-effecting RPC', () => {
    const spec = METHODS['node.session.rewind']
    assert.ok(spec)
    assert.equal(spec.direction, 'hub_to_device')
    assert.equal(spec.auth, 'device')
    assert.equal(spec.sideEffects, true)
  })

  test('validates SessionRewindParamsSchema and rejects negative keepCompletedTurns', () => {
    const ok = SessionRewindParamsSchema.parse({
      sessionId: 'ses_1',
      keepCompletedTurns: 0,
      stopIfRunning: true,
    })
    assert.equal(ok.keepCompletedTurns, 0)
    assert.equal(ok.stopIfRunning, true)
    assert.equal(ok.dropQueue, true)

    assert.throws(() => SessionRewindParamsSchema.parse({
      sessionId: 'ses_1',
      keepCompletedTurns: -1,
    }))
  })

  test('validates SessionRewindResultSchema across all 4 rewind modes and enforces fileChangesReverted=false', () => {
    for (const mode of ['native_rewind', 'fork_swap', 'fresh_reset', 'context_replay'] as const) {
      const parsed = SessionRewindResultSchema.parse({
        rewound: true,
        mode,
        engineRef: mode === 'fresh_reset' || mode === 'context_replay' ? null : 'eng_2',
        fileChangesReverted: false,
      })
      assert.equal(parsed.mode, mode)
      assert.equal(parsed.fileChangesReverted, false)
    }

    assert.throws(() => SessionRewindResultSchema.parse({
      rewound: true,
      mode: 'native_rewind',
      fileChangesReverted: true,
    }))
  })

  test('accepts timelineRev on SessionMeta, StreamMsg reset, and EventsAfterRequest', () => {
    const meta = SessionMetaSchema.parse({
      id: 'ses_1',
      agentId: 'claude',
      title: 'Test',
      state: 'idle',
      startedBy: 'you',
      writes: true,
      permissionMode: 'full',
      modeId: 'bypassPermissions',
      timelineRev: 3,
    })
    assert.equal(meta.timelineRev, 3)

    const reset = StreamMsgSchema.parse({
      type: 'reset',
      resetSeq: 12,
      sessionId: 'ses_1',
      reason: 'rewind',
      timelineRev: 3,
    })
    assert.equal(reset.type, 'reset')
    if (reset.type === 'reset') {
      assert.equal(reset.timelineRev, 3)
      assert.equal(reset.reason, 'rewind')
    }

    const afterReq = EventsAfterRequestSchema.parse({
      sessionId: 'ses_1',
      after: 'seq:5',
      timelineRev: 2,
    })
    assert.equal(afterReq.timelineRev, 2)
  })
})
