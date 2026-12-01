import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  METHODS,
  DeliverParamsSchema,
  DeliverResultSchema,
  QueueEditParamsSchema,
  QueueEditResultSchema,
  QueueSteerParamsSchema,
  QueueSteerResultSchema,
  deliveryCapabilitiesOf,
  httpStatusOf,
  isKnownErrorCode,
  isRetryable,
  parseRequest,
  parseResult,
} from '../src/index.ts'

const UUID_1 = '11111111-1111-4111-8111-111111111111'

describe('queue edit / steer protocol contracts', () => {
  test('METHODS registers node.session.queue_edit and node.session.queue_steer as hub_to_device side-effecting RPCs', () => {
    for (const m of ['node.session.queue_edit', 'node.session.queue_steer'] as const) {
      assert.equal(METHODS[m].direction, 'hub_to_device', m)
      assert.equal(METHODS[m].auth, 'device', m)
      assert.equal(METHODS[m].sideEffects, true, m)
    }
    assert.equal(METHODS['node.session.queue_edit'].params, QueueEditParamsSchema)
    assert.equal(METHODS['node.session.queue_edit'].result, QueueEditResultSchema)
    assert.equal(METHODS['node.session.queue_steer'].params, QueueSteerParamsSchema)
    assert.equal(METHODS['node.session.queue_steer'].result, QueueSteerResultSchema)
  })

  test('queue_edit params validate sessionId, UUID inputId, and non-empty text', () => {
    const ok = parseRequest(
      { type: 'request', id: 'q1', method: 'node.session.queue_edit', params: { sessionId: 'ses_1', inputId: UUID_1, text: 'updated text' } },
      'hub_to_device',
    )
    assert.ok(ok.ok)

    const empty = parseRequest(
      { type: 'request', id: 'q2', method: 'node.session.queue_edit', params: { sessionId: 'ses_1', inputId: UUID_1, text: '' } },
      'hub_to_device',
    )
    assert.ok(!empty.ok && empty.error.code === 'E_VALIDATION')

    const badUuid = parseRequest(
      { type: 'request', id: 'q3', method: 'node.session.queue_edit', params: { sessionId: 'ses_1', inputId: 'not-uuid', text: 'hi' } },
      'hub_to_device',
    )
    assert.ok(!badUuid.ok && badUuid.error.code === 'E_VALIDATION')
  })

  test('queue_steer params and result schemas validate landed, stopIfUnsupported, and optional queue snapshot', () => {
    const reqOk = parseRequest(
      { type: 'request', id: 's1', method: 'node.session.queue_steer', params: { sessionId: 'ses_1', inputId: UUID_1, stopIfUnsupported: true } },
      'hub_to_device',
    )
    assert.ok(reqOk.ok)

    const resOk = parseResult('node.session.queue_steer', {
      steered: true,
      landed: 'steer',
      interrupted: true,
      queue: { sessionId: 'ses_1', revision: 4, items: [] },
    })
    assert.ok(resOk.ok)

    const resStopSend = parseResult('node.session.queue_steer', {
      steered: true,
      landed: 'stop_and_send',
      interrupted: true,
      stopAndSent: true,
      queue: { sessionId: 'ses_1', revision: 5, items: [] },
    })
    assert.ok(resStopSend.ok)

    const resBad = parseResult('node.session.queue_steer', { steered: true, landed: 'invalid' })
    assert.ok(!resBad.ok)
  })

  test('deliveryCapabilitiesOf derives explicit interrupt/queue/ask modes for steer=false vs steer=true agents', () => {
    const agy = deliveryCapabilitiesOf({ steer: false, queue: { supported: true, durable: false }, ask: [] })
    assert.deepEqual(agy.modes, ['queue', 'ask'])
    assert.equal(agy.interrupt, false)
    assert.equal(agy.queue, true)
    assert.equal(agy.ask, true)
    assert.deepEqual(agy.askModes, ['digest'])
    assert.equal(agy.stopAndSend, true)

    const claude = deliveryCapabilitiesOf({ steer: true, queue: { supported: true, durable: false }, ask: [] })
    assert.deepEqual(claude.modes, ['interrupt', 'queue', 'ask'])
    assert.equal(claude.interrupt, true)
    assert.equal(claude.stopAndSend, false)
    assert.deepEqual(claude.askModes, ['digest'])

    const codex = deliveryCapabilitiesOf({ steer: true, queue: { supported: true, durable: false }, ask: ['fork', 'snapshot'] })
    assert.deepEqual(codex.modes, ['interrupt', 'queue', 'ask'])
    assert.deepEqual(codex.askModes, ['fork', 'snapshot', 'digest'])
  })

  test('E_INTERRUPT_UNSUPPORTED error code and explicit delivery result fields validate cleanly', () => {
    assert.equal(isKnownErrorCode('E_INTERRUPT_UNSUPPORTED'), true)
    assert.equal(httpStatusOf('E_INTERRUPT_UNSUPPORTED'), 422)
    assert.equal(isRetryable('E_INTERRUPT_UNSUPPORTED'), false)

    const p = DeliverParamsSchema.parse({
      sessionId: 'ses_1',
      inputId: UUID_1,
      text: 'stop and redirect',
      when: 'interrupt',
      stopAndSend: true,
    })
    assert.equal(p.stopAndSend, true)

    const r = DeliverResultSchema.parse({
      sessionId: 'ses_1',
      inputId: UUID_1,
      landed: 'rejected',
      queued: false,
      mode: 'interrupt',
      supportedModes: ['queue', 'ask'],
      fallbackActions: ['queue', 'ask', 'stop_and_send'],
      code: 'E_INTERRUPT_UNSUPPORTED',
      reason: 'steer=false',
    })
    assert.equal(r.code, 'E_INTERRUPT_UNSUPPORTED')
    assert.deepEqual(r.supportedModes, ['queue', 'ask'])
  })
})
