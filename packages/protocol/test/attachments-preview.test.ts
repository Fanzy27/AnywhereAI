import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ATTACHMENT_LIMITS,
  SessionMetaSchema,
  AgentEventSchema,
  SessionEventDraftSchema,
  sealEvent,
} from '../src/index.ts'
import { fromAgentEvent, toAgentEvents } from '../src/web-bridge.ts'

test('ATTACHMENT_LIMITS exports expected bounds', () => {
  assert.equal(ATTACHMENT_LIMITS.maxBytes, 25 * 1024 * 1024)
  assert.equal(ATTACHMENT_LIMITS.maxImageBytes, 10 * 1024 * 1024)
  assert.equal(ATTACHMENT_LIMITS.maxPasteBytes, 2 * 1024 * 1024)
  assert.equal(ATTACHMENT_LIMITS.maxCount, 20)
})

test('web-bridge preserves mediaType and ref additively while remaining backward compatible', () => {
  const withRef = AgentEventSchema.parse({
    t: 'user',
    at: 1_700_000_000_000,
    id: 'u-att-1',
    text: '',
    attachments: [
      { id: 'att_1', name: 'shot.png', kind: 'image', mediaType: 'image/png', size: 1234, ref: '/api/v1/attachments/att_1' },
      { id: 'att_2', name: 'notes.txt', kind: 'file', size: 42 },
    ],
  })
  const drafts = fromAgentEvent(withRef, { sessionId: 'ses-1' })
  assert.equal(drafts.length, 1)
  assert.ok(SessionEventDraftSchema.safeParse(drafts[0]).success)
  const projected = toAgentEvents([sealEvent(drafts[0]!, 1)])
  assert.equal(projected.length, 1)
  const u = projected[0]!
  assert.equal(u.t, 'user')
  if (u.t === 'user') {
    assert.deepEqual(u.attachments, [
      { id: 'att_1', name: 'shot.png', kind: 'image', mediaType: 'image/png', size: 1234, ref: '/api/v1/attachments/att_1' },
      { id: 'att_2', name: 'notes.txt', kind: 'file', size: 42 },
    ])
  }
})

test('SessionMetaSchema accepts lastPreview up to 300 chars and rejects longer values', () => {
  const ok = SessionMetaSchema.safeParse({
    id: 'ses_123',
    agentId: 'ag_1',
    title: 'Demo',
    state: 'idle',
    startedBy: 'you',
    writes: false,
    lastPreview: 'a'.repeat(300),
  })
  assert.ok(ok.success)
  assert.equal(ok.data.lastPreview?.length, 300)

  const tooLong = SessionMetaSchema.safeParse({
    id: 'ses_123',
    agentId: 'ag_1',
    title: 'Demo',
    state: 'idle',
    startedBy: 'you',
    writes: false,
    lastPreview: 'a'.repeat(301),
  })
  assert.equal(tooLong.success, false)
})
