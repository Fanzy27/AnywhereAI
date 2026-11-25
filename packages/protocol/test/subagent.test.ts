/**
 * Subagent catalog/continuation schemas, methods and error codes (inspector-panel contract 2026-11-22 §1). Own work.
 * The catalog is device-reported: these tests only pin the wire shape and the method registry flags, never a runtime.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SubagentEntrySchema, SubagentListParamsSchema, SubagentListResultSchema, SubagentPromptParamsSchema, SubagentPromptResultSchema } from '../src/subagent.ts'
import { METHODS, METHOD_NAMES, isKnownMethod } from '../src/methods.ts'
import { ERROR_REGISTRY, isKnownErrorCode, httpStatusOf, isRetryable, errorI18nKey } from '../src/errors.ts'

test('subagent entry: a child row parses, unknown modes/activities are rejected, loose extras are preserved', () => {
  const row = SubagentEntrySchema.parse({
    id: 'child-1', label: 'explore auth', mode: 'continuable', activity: 'running', parentId: 'native-1', depth: 2, hasChildren: false, extra: 'kept',
  })
  assert.equal(row.mode, 'continuable')
  assert.equal(row.activity, 'running')
  assert.equal(row.depth, 2)
  assert.equal((row as Record<string, unknown>)['extra'], 'kept')
  // every mode the contract names is accepted; only names/labels are optional strings
  for (const mode of ['one-shot', 'continuable', 'external', 'unknown']) assert.equal(SubagentEntrySchema.parse({ id: 'c', mode }).mode, mode)
  for (const bad of [
    { id: 'c', mode: 'resumable' },
    { id: 'c', mode: 'continuable', activity: 'failed' },
    { id: 'c', mode: 'continuable', depth: 0 },
    { id: 'c', mode: 'continuable', depth: 1.5 },
    { id: '', mode: 'continuable' },
    { id: 'c', mode: 'continuable', name: 'x'.repeat(201) },
  ]) assert.equal(SubagentEntrySchema.safeParse(bad).success, false, JSON.stringify(bad))
})

test('subagent list params/result: platform session id in, {supported, subagents} out', () => {
  assert.deepEqual(SubagentListParamsSchema.parse({ sessionId: 'ses-1' }), { sessionId: 'ses-1' })
  assert.equal(SubagentListParamsSchema.safeParse({}).success, false)
  const result = SubagentListResultSchema.parse({ supported: false, subagents: [] })
  assert.deepEqual(result, { supported: false, subagents: [] })
  assert.equal(SubagentListResultSchema.safeParse({ subagents: [] }).success, false, 'supported is required')
  // an unsupported device still returns a valid (empty) result
  assert.deepEqual(SubagentListResultSchema.parse({ supported: true, subagents: [{ id: 'c', mode: 'one-shot', activity: 'inactive' }] }).subagents.length, 1)
})

test('subagent prompt params: delivery defaults to queue, requestId must be a UUID, result messageId optional', () => {
  const parsed = SubagentPromptParamsSchema.parse({ sessionId: 'ses-1', childId: 'child-1', text: 'continue please' })
  assert.equal(parsed.delivery, 'queue')
  assert.equal('requestId' in parsed, false)
  assert.equal(SubagentPromptParamsSchema.parse({ sessionId: 's', childId: 'c', text: 'x', delivery: 'steer' }).delivery, 'steer')
  const withId = SubagentPromptParamsSchema.parse({ sessionId: 's', childId: 'c', text: 'x', requestId: '00000000-0000-4000-8000-000000000001' })
  assert.equal(withId.requestId, '00000000-0000-4000-8000-000000000001')
  assert.equal(SubagentPromptParamsSchema.safeParse({ sessionId: 's', childId: 'c', text: 'x', requestId: 'not-a-uuid' }).success, false)
  assert.equal(SubagentPromptParamsSchema.safeParse({ sessionId: 's', childId: 'c', text: 'x', delivery: 'now' }).success, false)
  assert.equal(SubagentPromptParamsSchema.safeParse({ sessionId: 's', childId: 'c' }).success, false, 'text is required')
  assert.deepEqual(SubagentPromptResultSchema.parse({}), {})
  assert.equal(SubagentPromptResultSchema.parse({ messageId: 'msg-1' }).messageId, 'msg-1')
  assert.equal(SubagentPromptResultSchema.safeParse({ messageId: 'x'.repeat(201) }).success, false, 'messageId is bounded to 200 chars')
})

test('both methods are catalogued hub → device; list is read-only, prompt is side-effecting', () => {
  assert.ok(isKnownMethod('node.subagent.list'))
  assert.ok(isKnownMethod('node.subagent.prompt'))
  assert.ok(METHOD_NAMES.includes('node.subagent.list'))
  assert.ok(METHOD_NAMES.includes('node.subagent.prompt'))
  assert.equal(METHODS['node.subagent.list'].direction, 'hub_to_device')
  assert.equal(METHODS['node.subagent.prompt'].direction, 'hub_to_device')
  assert.equal(METHODS['node.subagent.list'].auth, 'device')
  assert.equal(METHODS['node.subagent.prompt'].auth, 'device')
  assert.equal(METHODS['node.subagent.list'].sideEffects, false, 'listing must never be retried/ledgered as a side effect')
  assert.equal(METHODS['node.subagent.prompt'].sideEffects, true, 'a continuation is a side effect: no auto retry after a disconnect')
  assert.equal(METHODS['node.subagent.list'].params, SubagentListParamsSchema)
  assert.equal(METHODS['node.subagent.prompt'].params, SubagentPromptParamsSchema)
})

test('subagent error codes: E_SUBAGENT_NOT_RESUMABLE is 409, E_SUBAGENT_UNAVAILABLE is 503, neither is retryable', () => {
  assert.ok(isKnownErrorCode('E_SUBAGENT_NOT_RESUMABLE'))
  assert.ok(isKnownErrorCode('E_SUBAGENT_UNAVAILABLE'))
  assert.equal(httpStatusOf('E_SUBAGENT_NOT_RESUMABLE'), 409)
  assert.equal(httpStatusOf('E_SUBAGENT_UNAVAILABLE'), 503)
  assert.equal(isRetryable('E_SUBAGENT_NOT_RESUMABLE'), false)
  assert.equal(isRetryable('E_SUBAGENT_UNAVAILABLE'), false)
  assert.equal(ERROR_REGISTRY.E_SUBAGENT_NOT_RESUMABLE.origin, 'own')
  assert.equal(ERROR_REGISTRY.E_SUBAGENT_UNAVAILABLE.origin, 'own')
  assert.equal(errorI18nKey('E_SUBAGENT_NOT_RESUMABLE'), 'error.E_SUBAGENT_NOT_RESUMABLE')
  assert.ok(ERROR_REGISTRY.E_SUBAGENT_UNAVAILABLE.description.length > 0)
})
