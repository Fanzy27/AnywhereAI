import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { formatCursor, parseCursor, Cursor } from '../src/common.ts'
import { EventsAfterRequestSchema, EventsAfterResponseSchema, SnapshotResponseSchema, HistoryRequestSchema, HistoryResponseSchema, SnapshotRequiredReasonSchema } from '../src/recovery.ts'
import { DeliverParamsSchema, DeliverResultSchema, SessionQueueStateSchema, QUEUE_LIMIT, DeliverWhenSchema } from '../src/deliver.ts'
import { LeaseSchema, LeaseAcquireParamsSchema, LeaseReleaseParamsSchema, LeaseTakenDetailsSchema } from '../src/lease.ts'
import { DigestEntrySchema, DigestHeadSchema, DigestPullParamsSchema, DigestPullResultSchema } from '../src/digest.ts'
import { TaskSchema, StateChangedSchema } from '../src/task.ts'
import { makeError } from '../src/errors.ts'
import { LIMITS } from '../src/limits.ts'

const meta = { id: 's1', agentId: 'a', title: 't', state: 'idle', startedBy: 'you', writes: false }
const ev = (seq: number) => ({ kind: 'text_delta', text: 'x', sessionId: 's1', agentPath: [], seq, receivedAt: 1 })
const UUID = '11111111-1111-4111-8111-111111111111'

describe('cursor', () => {
  test('format/parse round trip; invalid forms rejected', () => {
    assert.equal(formatCursor(0), 'seq:0'); assert.equal(parseCursor(formatCursor(123)), 123)
    for (const bad of ['seq:', 'seq:-1', 'seq:01', 'seq:1.5', 'n:1', '5']) assert.equal(Cursor.safeParse(bad).success, false, bad)
    assert.throws(() => parseCursor('seq:01')); assert.throws(() => parseCursor('seq:99999999999999999999')); assert.throws(() => formatCursor(-1)); assert.throws(() => formatCursor(1.5))
  })
})

describe('recovery / snapshot / history', () => {
  test('events.after request defaults limit and enforces cap', () => {
    assert.equal(EventsAfterRequestSchema.parse({ sessionId: 's', after: 'seq:3' }).limit, LIMITS.defaultPageEvents)
    assert.equal(EventsAfterRequestSchema.safeParse({ sessionId: 's', after: 'seq:3', limit: LIMITS.maxPageEvents + 1 }).success, false)
    assert.equal(EventsAfterRequestSchema.safeParse({ sessionId: 's', after: 3 }).success, false)
  })
  test('events.after response: ascending events, cursor, asOfSeq, snapshotRequired reasons', () => {
    const ok = EventsAfterResponseSchema.parse({ sessionId: 's', events: [ev(4), ev(5)], nextCursor: 'seq:5', hasMore: false, asOfSeq: 5, serverTime: 9 })
    assert.equal(ok.snapshotRequired, false)
    const sr = EventsAfterResponseSchema.parse({ sessionId: 's', events: [], nextCursor: 'seq:3', hasMore: false, asOfSeq: 2, snapshotRequired: true, snapshotRequiredReason: 'after_beyond_current', serverTime: 9 })
    assert.equal(sr.snapshotRequiredReason, 'after_beyond_current')
    for (const r of ['after_beyond_current', 'before_reset', 'unstable_read', 'too_many_events', 'session_reset']) assert.ok(SnapshotRequiredReasonSchema.safeParse(r).success)
    assert.equal(EventsAfterResponseSchema.safeParse({ sessionId: 's', events: [{ ...ev(1), seq: undefined }], nextCursor: 'seq:1', hasMore: false, asOfSeq: 1, serverTime: 1 }).success, false, 'events must be durable (seq)')
  })
  test('snapshot carries asOfSeq watermark and a page-back pointer', () => {
    const s = SnapshotResponseSchema.parse({ session: meta, asOfSeq: 10, cursor: 'seq:10', events: [ev(9), ev(10)], hasMoreBefore: true, oldestOrderSeq: 9, serverTime: 1, pendingRequests: ['r1'] })
    assert.equal(s.asOfSeq, 10); assert.equal(s.oldestOrderSeq, 9)
    assert.ok(SnapshotResponseSchema.safeParse({ session: meta, asOfSeq: 0, cursor: 'seq:0', events: [], hasMoreBefore: false, oldestOrderSeq: null, serverTime: 1 }).success)
    assert.equal(SnapshotResponseSchema.safeParse({ session: meta, cursor: 'seq:0', events: [], hasMoreBefore: false, oldestOrderSeq: null, serverTime: 1 }).success, false, 'asOfSeq required')
  })
  test('history paging by beforeOrderSeq never advances the live cursor', () => {
    const q = HistoryRequestSchema.parse({ sessionId: 's', beforeOrderSeq: 9 }); assert.equal(q.beforeOrderSeq, 9)
    const r = HistoryResponseSchema.parse({ sessionId: 's', events: [ev(7), ev(8)], hasMore: true, nextBeforeOrderSeq: 7 })
    assert.equal(r.cursorAdvance, 'none'); assert.equal(HistoryResponseSchema.safeParse({ sessionId: 's', events: [], hasMore: false, nextBeforeOrderSeq: null, cursorAdvance: 'live' }).success, false)
    assert.equal(HistoryRequestSchema.safeParse({ sessionId: 's' }).success, false)
  })
})

describe('deliver / queue', () => {
  test('when ∈ now|after_turn|when_idle|interrupt, default now; origin recorded; UUID inputId required', () => {
    for (const w of ['now', 'after_turn', 'when_idle', 'interrupt']) assert.ok(DeliverWhenSchema.safeParse(w).success)
    assert.equal(DeliverWhenSchema.safeParse('later').success, false)
    const p = DeliverParamsSchema.parse({ sessionId: 's', inputId: UUID, text: 'hi', origin: { kind: 'notification', source: 'ci' } }); assert.equal(p.when, 'now'); assert.equal(p.origin?.kind, 'notification')
    assert.equal(DeliverParamsSchema.safeParse({ sessionId: 's', inputId: 'abc', text: 'hi' }).success, false)
    assert.equal(DeliverParamsSchema.safeParse({ sessionId: 's', inputId: UUID, text: 'hi', origin: { kind: 'robot' } }).success, false)
  })
  test('deliver result landed values', () => {
    for (const landed of ['prompt', 'steer', 'queue', 'rejected']) assert.ok(DeliverResultSchema.safeParse({ sessionId: 's', inputId: UUID, landed, queued: landed === 'queue' }).success)
    assert.equal(DeliverResultSchema.safeParse({ sessionId: 's', inputId: UUID, landed: 'lost', queued: false }).success, false)
  })
  test('queue state: full snapshot with revision, capped at 20', () => {
    const item = (i: number) => ({ inputId: UUID, status: 'queued', position: i })
    assert.ok(SessionQueueStateSchema.safeParse({ sessionId: 's', revision: 3, items: [item(0)] }).success)
    assert.equal(SessionQueueStateSchema.safeParse({ sessionId: 's', revision: 3, items: Array.from({ length: QUEUE_LIMIT + 1 }, (_, i) => item(i)) }).success, false)
    assert.equal(SessionQueueStateSchema.safeParse({ sessionId: 's', revision: 3, items: [{ ...item(0), status: 'lost' }] }).success, false)
  })
})

describe('lease', () => {
  test('lease shape; release needs leaseId or sessionId; taken details carry the holder', () => {
    assert.ok(LeaseSchema.safeParse({ leaseId: 'l', deviceId: 'd', cwd: '/tmp/x', sessionId: 's', acquiredAt: 1 }).success)
    assert.ok(LeaseAcquireParamsSchema.safeParse({ cwd: '/tmp/x', sessionId: 's' }).success)
    assert.equal(LeaseAcquireParamsSchema.safeParse({ cwd: '', sessionId: 's' }).success, false)
    assert.equal(LeaseReleaseParamsSchema.safeParse({ reason: 'manual' }).success, false)
    assert.ok(LeaseReleaseParamsSchema.safeParse({ sessionId: 's', reason: 'archived' }).success)
    const err = makeError('E_WRITE_LEASE_TAKEN', 'directory has a writer', { holder: { sessionId: 's9', title: 'other' } })
    assert.ok(LeaseTakenDetailsSchema.safeParse(err.details).success)
  })
})

describe('digest / task', () => {
  const entry = { sessionId: 's', turn: 1, replyText: 'done', replyLen: 4, replyTruncated: false, outcome: 'done' }
  test('digest entry: required fields, outcome enum, bounded paths', () => {
    assert.ok(DigestEntrySchema.safeParse({ ...entry, filesTouched: { paths: ['a.ts'], total: 1 }, toolsUsed: { bash: 3 }, tokens: { in: 1, out: 2 } }).success)
    assert.equal(DigestEntrySchema.safeParse({ ...entry, outcome: 'exploded' }).success, false)
    assert.equal(DigestEntrySchema.safeParse({ ...entry, turn: -1 }).success, false)
    assert.equal(DigestEntrySchema.safeParse({ ...entry, filesTouched: { paths: Array.from({ length: 21 }, () => 'x'), total: 21 } }).success, false)
  })
  test('digest head + pull (idempotent by lastEventSeq / sinceSeq)', () => {
    assert.ok(DigestHeadSchema.safeParse({ sessionId: 's', agentId: 'a', privacy: 'normal', turnCount: 1, lastEventSeq: 5, digestState: 'fresh', topics: ['a'] }).success)
    assert.equal(DigestHeadSchema.safeParse({ sessionId: 's', agentId: 'a', privacy: 'secret', turnCount: 1, lastEventSeq: 5, digestState: 'fresh' }).success, false)
    assert.equal(DigestHeadSchema.safeParse({ sessionId: 's', agentId: 'a', privacy: 'normal', turnCount: 1, lastEventSeq: 5, digestState: 'fresh', topics: Array.from({ length: 9 }, () => 't') }).success, false)
    assert.ok(DigestPullParamsSchema.safeParse({ sinceSeq: 0 }).success)
    assert.ok(DigestPullResultSchema.safeParse({ entries: [entry], throughSeq: 3, hasMore: false }).success)
  })
  test('task + state change', () => {
    assert.ok(TaskSchema.safeParse({ id: 'tk_1', title: 't', goal: 'g', state: 'running', agentId: 'a', startedAt: '2026-11-19T10:00:00Z', doneWhen: [] }).success)
    assert.equal(TaskSchema.safeParse({ id: 'tk_1', title: 't', goal: 'g', state: 'napping', agentId: 'a', startedAt: '2026-11-19T10:00:00Z', doneWhen: [] }).success, false)
    assert.equal(TaskSchema.safeParse({ id: 'tk_1', title: 't', goal: 'g', state: 'done', agentId: 'a', startedAt: 'yesterday', doneWhen: [] }).success, false)
    assert.ok(StateChangedSchema.safeParse({ taskId: 'tk', from: 'running', to: 'review', cause: 'session' }).success)
  })
})
