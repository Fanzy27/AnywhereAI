import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DeliverParamsSchema,
  MESSAGE_MENTION_LIMIT,
  MessageMentionRefSchema,
  parseRequest,
} from '../src/index.ts'

const UUID_1 = '11111111-1111-4111-8111-111111111111'

describe('MessageMentionRefSchema & DeliverParams.references protocol contract', () => {
  test('validates session and agent mention references with optional project/cwd metadata', () => {
    const sessionRef = MessageMentionRefSchema.parse({
      kind: 'session',
      id: 'ses_alpha_1',
      label: '登录改造',
      projectId: 'prj_pch',
      projectName: 'PCH-IX',
      cwd: '/work/pch-ix',
      agentId: 'dev_mac:claude',
      agentName: 'Claude Code',
      deviceName: 'MacBook',
    })
    assert.equal(sessionRef.kind, 'session')
    assert.equal(sessionRef.id, 'ses_alpha_1')
    assert.equal(sessionRef.projectName, 'PCH-IX')

    const agentRef = MessageMentionRefSchema.parse({
      kind: 'agent',
      id: 'chief',
      label: 'Anywhere',
    })
    assert.equal(agentRef.kind, 'agent')
    assert.equal(agentRef.id, 'chief')
  })

  test('rejects invalid mention kind or empty label/id', () => {
    assert.equal(MessageMentionRefSchema.safeParse({ kind: 'doc', id: 'd1', label: 'README' }).success, false)
    assert.equal(MessageMentionRefSchema.safeParse({ kind: 'session', id: '', label: 'Title' }).success, false)
    assert.equal(MessageMentionRefSchema.safeParse({ kind: 'session', id: 'ses_1', label: '' }).success, false)
  })

  test('DeliverParamsSchema accepts optional references up to MESSAGE_MENTION_LIMIT and stays backward-compatible when omitted', () => {
    const withoutRefs = DeliverParamsSchema.safeParse({
      sessionId: 'ses_target',
      inputId: UUID_1,
      text: 'plain message',
    })
    assert.equal(withoutRefs.success, true)

    const withRefs = parseRequest(
      {
        type: 'request',
        id: 'req_m1',
        method: 'node.session.send',
        params: {
          sessionId: 'ses_target',
          inputId: UUID_1,
          text: '对比 @登录改造 和 @登录改造',
          references: [
            { kind: 'session', id: 'ses_1', label: '登录改造', projectId: 'prj_a', projectName: 'PCH-IX', cwd: '/work/pch-ix' },
            { kind: 'session', id: 'ses_2', label: '登录改造', projectId: 'prj_b', projectName: 'Backend-API', cwd: '/work/backend-api' },
          ],
        },
      },
      'hub_to_device',
    )
    assert.equal(withRefs.ok, true)

    const tooMany = DeliverParamsSchema.safeParse({
      sessionId: 'ses_target',
      inputId: UUID_1,
      text: 'many refs',
      references: Array.from({ length: MESSAGE_MENTION_LIMIT + 1 }, (_, i) => ({
        kind: 'session',
        id: `ses_${String(i)}`,
        label: `Session ${String(i)}`,
      })),
    })
    assert.equal(tooMany.success, false)
  })
})
