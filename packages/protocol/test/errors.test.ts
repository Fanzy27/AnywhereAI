import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ERROR_REGISTRY, ERROR_CODES, isKnownErrorCode, httpStatusOf, isRetryable, errorI18nKey, ErrorObjectSchema, makeError, ProtocolError } from '../src/errors.ts'
import { FAILURE_CLASSES, FAILURE_INFO, classifyFailure, failureInfoOf } from '../src/failure.ts'
import { AgentEventSchema } from '../src/agent-event.ts'
import { fromAgentEvent, toAgentEvents } from '../src/web-bridge.ts'
import { tierForNativeMode } from '../src/permission-modes.ts'
import { AgentCapabilitiesSchema } from '../src/node-hello.ts'

const REQUIRED = {
  E_WRITE_LEASE_TAKEN: [409, false], E_DEVICE_OFFLINE: [503, true], E_DEVICE_AMBIGUOUS: [409, false], E_FORK_UNSUPPORTED: [422, false],
  E_GUIDE_UNREAD: [428, false], E_STALE_BASE: [409, false], E_UNAUTHENTICATED: [401, false], E_RATE_LIMITED: [429, true],
  E_VALIDATION: [400, false], E_NOT_FOUND: [404, false], E_CONFLICT: [409, false], E_UNSUPPORTED_VERSION: [426, false], E_PAYLOAD_TOO_LARGE: [413, false],
} as const

test('every required code exists with the expected http status and retryable flag', () => {
  for (const [code, [http, retry]] of Object.entries(REQUIRED)) {
    assert.ok(isKnownErrorCode(code), code)
    assert.equal(httpStatusOf(code), http, `${code} http`)
    assert.equal(isRetryable(code), retry, `${code} retryable`)
    assert.equal(ERROR_REGISTRY[code as keyof typeof ERROR_REGISTRY].origin, 'required')
  }
})
test('codes are stable English constants, statuses are valid HTTP errors', () => {
  for (const code of ERROR_CODES) {
    assert.match(code, /^E_[A-Z0-9_]+$/)
    assert.ok(httpStatusOf(code) >= 400 && httpStatusOf(code) < 600)
    assert.equal(errorI18nKey(code), `error.${code}`)
    assert.ok(ERROR_REGISTRY[code].description.length > 0)
  }
  assert.equal(new Set(ERROR_CODES).size, ERROR_CODES.length)
})
test('design-doc codes from super-agent-tools §8 are present', () => {
  for (const c of ['E_PRIVATE', 'E_BUDGET', 'E_WAITING_LOOP', 'E_TODO_CLOSED', 'E_ASK_TIMEOUT', 'E_INPUT_REJECTED', 'E_SESSION_NOT_FOUND', 'E_NO_AGENT', 'E_AGENT_UNAVAILABLE', 'E_NO_ENGINE_REF', 'E_SESSION_BOUND_ELSEWHERE']) assert.ok(isKnownErrorCode(c), c)
})
test('iteration 3 pack and todo error codes have expected HTTP status and retryable=false', () => {
  const cases = {
    E_PACK_UNKNOWN: 404,
    E_PACK_SCOPE: 400,
    E_TODO_NOT_FOUND: 404,
    E_ALREADY_LAUNCHED: 409,
  } as const
  for (const [code, http] of Object.entries(cases)) {
    assert.ok(isKnownErrorCode(code), code)
    assert.equal(httpStatusOf(code), http, `${code} http`)
    assert.equal(isRetryable(code), false, `${code} retryable`)
  }
})
test('model and effort unsupported codes are registered as non-retryable HTTP 422 errors', () => {
  for (const code of ['E_MODEL_UNSUPPORTED', 'E_EFFORT_UNSUPPORTED'] as const) {
    assert.ok(isKnownErrorCode(code), code)
    assert.equal(httpStatusOf(code), 422, `${code} http`)
    assert.equal(isRetryable(code), false, `${code} retryable`)
    assert.equal(ERROR_REGISTRY[code].origin, 'own')
  }
})
test('unknown code (newer peer) parses and is treated conservatively', () => {
  const e = ErrorObjectSchema.parse({ code: 'E_FUTURE_THING', message: 'x', extra: 1 })
  assert.equal(e.code, 'E_FUTURE_THING'); assert.equal((e as Record<string, unknown>).extra, 1)
  assert.equal(httpStatusOf('E_FUTURE_THING'), 500); assert.equal(isRetryable('E_FUTURE_THING'), false)
})
test('error object rejects malformed shapes', () => {
  for (const bad of [{ message: 'x' }, { code: 'lowercase', message: 'x' }, { code: 'E_X' }, { code: 5, message: 'x' }, 'E_X', null]) assert.equal(ErrorObjectSchema.safeParse(bad).success, false)
})
test('ProtocolError round trips through toObject', () => {
  const err = new ProtocolError('E_WRITE_LEASE_TAKEN', 'busy', { holder: { sessionId: 's1' } })
  assert.deepEqual(ErrorObjectSchema.parse(err.toObject()), makeError('E_WRITE_LEASE_TAKEN', 'busy', { holder: { sessionId: 's1' } }))
  assert.ok(err instanceof Error && err.code === 'E_WRITE_LEASE_TAKEN')
})
test('failure classes: every class has info; unknown degrades to unknown', () => {
  for (const c of FAILURE_CLASSES) assert.ok(FAILURE_INFO[c].i18nKey === `failure.${c}`)
  assert.equal(failureInfoOf('from_the_future').i18nKey, 'failure.unknown')
  assert.equal(FAILURE_INFO.auth.userAction, 'login'); assert.equal(FAILURE_INFO.rate_limited.retryable, true); assert.equal(FAILURE_INFO.quota.retryable, false)
})

test('classifyFailure prioritizes CLI version/compat errors over model patterns and requires model context for does not exist', () => {
  assert.equal(classifyFailure('E_CLI_VERSION_UNSUPPORTED: model requires a newer version of codex'), 'cli_version')
  assert.equal(classifyFailure('E_CLI_FLAG_UNSUPPORTED: unknown flag for model'), 'cli_version')
  assert.equal(classifyFailure('E_CLI_PROTOCOL_INCOMPATIBLE: unsupported model negotiation'), 'cli_version')
  assert.equal(classifyFailure('The "gpt-5.4" model requires a newer version of Codex'), 'cli_version')
  assert.equal(classifyFailure('Claude Code 2.1.10 does not support this model; version 2.1.30 or newer is required'), 'cli_version')
  assert.equal(FAILURE_INFO.cli_version.userAction, 'upgrade_cli')

  assert.equal(classifyFailure('directory /foo does not exist'), 'unknown')
  assert.equal(classifyFailure('ENOENT: file /tmp/worktree does not exist'), 'unknown')

  assert.equal(classifyFailure('The model `gpt-99` does not exist'), 'model_unavailable')
  assert.equal(classifyFailure('gpt-99 does not exist (model error)'), 'model_unavailable')
  assert.equal(classifyFailure('model not exist'), 'model_unavailable')
  assert.equal(classifyFailure('model not exist.'), 'model_unavailable')
})

test('web-bridge round-trips notice.details symmetrically, AgentEventSchema degrades future failure classes, and Claude auto/dontAsk map to write tier', () => {
  const projected = toAgentEvents([
    { sessionId: 's1', seq: 1, kind: 'notice', tone: 'warn', code: 'E_CLI_VERSION_UNSUPPORTED', text: 'old cli', details: { installedVersion: '1.0.0', minimumVersion: '2.0.0', upgradeHint: 'npm i -g claude' }, agentPath: [], receivedAt: 100 },
  ])
  assert.equal(projected.length, 1)
  assert.equal(projected[0]?.t, 'notice')
  assert.deepEqual((projected[0] as { details?: unknown }).details, { installedVersion: '1.0.0', minimumVersion: '2.0.0', upgradeHint: 'npm i -g claude' })

  const back = fromAgentEvent(projected[0]!, { sessionId: 's1' })
  assert.equal(back.length, 1)
  assert.equal(back[0]?.kind, 'notice')
  assert.deepEqual((back[0] as { details?: unknown }).details, { installedVersion: '1.0.0', minimumVersion: '2.0.0', upgradeHint: 'npm i -g claude' })

  const turnEnd = AgentEventSchema.parse({ t: 'turn.end', at: 100, turn: 1, reason: 'error', failure: { class: 'future_class_v9' } })
  assert.equal(turnEnd.t === 'turn.end' ? turnEnd.failure?.class : undefined, 'unknown')
  const inputDropped = AgentEventSchema.parse({ t: 'input.state', at: 100, state: 'dropped', failure: 'future_class_v9' })
  assert.equal(inputDropped.t === 'input.state' ? inputDropped.failure : undefined, 'unknown')

  assert.equal(tierForNativeMode('claude', 'auto'), 'write')
  assert.equal(tierForNativeMode('claude', 'dontAsk'), 'write')

  // Forward-compatible open transport string in AgentCapabilitiesSchema
  for (const t of ['sdk', 'app-server', 'acp', 'rpc', 'cli', 'future-rpc-v2']) {
    const parsed = AgentCapabilitiesSchema.parse({ fork: 'none', ask: [], steer: false, queue: { supported: false, durable: false }, withdraw: false, discover: false, transport: t })
    assert.equal(parsed.transport, t)
  }
  assert.throws(() => AgentCapabilitiesSchema.parse({ fork: 'none', ask: [], steer: false, queue: { supported: false, durable: false }, withdraw: false, discover: false, transport: '' }))
  assert.throws(() => AgentCapabilitiesSchema.parse({ fork: 'none', ask: [], steer: false, queue: { supported: false, durable: false }, withdraw: false, discover: false, transport: 'x'.repeat(65) }))
})
