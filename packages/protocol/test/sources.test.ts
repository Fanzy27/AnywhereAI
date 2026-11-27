import { test } from 'node:test'
import assert from 'node:assert/strict'
import { METHODS, parseRequest, redact, REDACTED, httpStatusOf, isRetryable } from '../src/index.ts'

test('local source protocol methods are registered with correct directions and validation', () => {
  assert.equal(METHODS['node.source.probe'].direction, 'hub_to_device')
  assert.equal(METHODS['node.source.sync'].direction, 'hub_to_device')
  assert.equal(METHODS['node.source.watch'].direction, 'hub_to_device')
  assert.equal(METHODS['core.source.push'].direction, 'device_to_hub')

  const probe = parseRequest({
    type: 'request',
    id: 'r1',
    method: 'node.source.probe',
    params: { provider: 'wechat_weflow', config: { baseUrl: 'http://127.0.0.1:5031' } },
  }, 'hub_to_device')
  assert.equal(probe.ok, true)
  if (probe.ok) assert.equal(probe.value.method, 'node.source.probe')

  const push = parseRequest({
    type: 'request',
    id: 'r2',
    method: 'core.source.push',
    params: {
      sourceId: 'src_1',
      events: [{
        externalId: 'wf-1',
        occurredAt: '2026-11-26T10:00:00Z',
        kind: 'message',
        actor: 'Alice',
        conversation: 'Product',
        title: '',
        text: 'Ship tonight',
        subject: { id: 'wechat:group:g1@chatroom', kind: 'group', label: 'Product' },
      }],
      cursors: { 'wechat:group:g1@chatroom': '1764151200' },
    },
  }, 'device_to_hub')
  assert.equal(push.ok, true)
  if (push.ok) assert.equal(push.value.method, 'core.source.push')
})

test('connector error codes and secret redaction', () => {
  assert.equal(httpStatusOf('E_CONNECTOR_UNAVAILABLE'), 503)
  assert.equal(isRetryable('E_CONNECTOR_UNAVAILABLE'), true)
  assert.equal(httpStatusOf('E_CONNECTOR_AUTH'), 401)
  assert.equal(isRetryable('E_CONNECTOR_AUTH'), false)
  assert.equal(httpStatusOf('E_CONNECTOR_CONFIG'), 400)

  const masked = redact({
    botToken: '123456:ABCDEF',
    appSecret: 'sec_999',
    imapPassword: 'abcd efgh ijkl mnop',
    weflowToken: 'wf_secret',
    note: 'using xoxb-1234567890-abcdef and xapp-1-A123-456789',
  }) as Record<string, unknown>
  assert.equal(masked.botToken, REDACTED)
  assert.equal(masked.appSecret, REDACTED)
  assert.equal(masked.imapPassword, REDACTED)
  assert.equal(masked.weflowToken, REDACTED)
  assert.equal(String(masked.note).includes('xoxb-'), false)
  assert.equal(String(masked.note).includes('xapp-'), false)
})
