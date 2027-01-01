/**
 * Failure classification for a failed turn. Classes are OAR's `FailureClass` (oar packages/oar/src/contracts/failure.ts,
 * Apache-2.0; re-declared structurally, no runtime dependency). `FAILURE_INFO` is our own table: how a client should
 * present / retry each class (fixes fluidity-a §AnywhereAI缺口 #7: auth vs quota were indistinguishable).
 */
import { z } from 'zod'
import { looseObject, IsoInstant } from './common.ts'

export const FAILURE_CLASSES = [
  'auth', 'quota', 'rate_limited', 'billing', 'model_unavailable', 'cli_version', 'input_too_large', 'invalid_request',
  'overloaded', 'provider', 'runtime_exited', 'limit_reached', 'output_schema', 'unknown',
] as const
export const FailureClassSchema = z.enum(FAILURE_CLASSES)
export type FailureClass = z.infer<typeof FailureClassSchema>

export interface FailureInfo {
  /** i18n key suffix: `failure.<class>`. */
  readonly i18nKey: string
  /** Same input may succeed later without user action (wait/backoff). */
  readonly retryable: boolean
  /** What the human must do, if anything. */
  readonly userAction: 'login' | 'wait' | 'pay_or_upgrade' | 'shorten_input' | 'change_model' | 'upgrade_cli' | 'fix_request' | 'restart_agent' | 'none'
}

export const FAILURE_INFO: Record<FailureClass, FailureInfo> = {
  auth: { i18nKey: 'failure.auth', retryable: false, userAction: 'login' },
  quota: { i18nKey: 'failure.quota', retryable: false, userAction: 'wait' },
  rate_limited: { i18nKey: 'failure.rate_limited', retryable: true, userAction: 'wait' },
  billing: { i18nKey: 'failure.billing', retryable: false, userAction: 'pay_or_upgrade' },
  model_unavailable: { i18nKey: 'failure.model_unavailable', retryable: false, userAction: 'change_model' },
  cli_version: { i18nKey: 'failure.cli_version', retryable: false, userAction: 'upgrade_cli' },
  input_too_large: { i18nKey: 'failure.input_too_large', retryable: false, userAction: 'shorten_input' },
  invalid_request: { i18nKey: 'failure.invalid_request', retryable: false, userAction: 'fix_request' },
  overloaded: { i18nKey: 'failure.overloaded', retryable: true, userAction: 'wait' },
  provider: { i18nKey: 'failure.provider', retryable: true, userAction: 'none' },
  runtime_exited: { i18nKey: 'failure.runtime_exited', retryable: false, userAction: 'restart_agent' },
  limit_reached: { i18nKey: 'failure.limit_reached', retryable: false, userAction: 'none' },
  output_schema: { i18nKey: 'failure.output_schema', retryable: false, userAction: 'none' },
  unknown: { i18nKey: 'failure.unknown', retryable: false, userAction: 'none' },
}

/** Unknown class strings from newer peers degrade to `unknown`. */
export function failureInfoOf(failure: string): FailureInfo {
  return (FAILURE_INFO as Record<string, FailureInfo | undefined>)[failure] ?? FAILURE_INFO.unknown
}

/** Classify a free-text provider error into a structured `FailureClass` so the UI can guide the user accurately. */
export function classifyFailure(text: string): FailureClass {
  const s = text.toLowerCase()
  if (/invalid api key|api.?key.?not.?valid|api_key_invalid|unauthorized|unauthenticated|not logged in|authentication|auth required|\b401\b|\bhttp 403\b|\b403 forbidden\b|\(code 403\)|\bstatus[:= ]+403\b|permission_denied|credential|login required|token.?expired|token.?revoked/.test(s)) return 'auth'
  if (/billing|insufficient_quota|credit balance|payment required|402/.test(s)) return 'billing'
  if (/usage limit|quota exceeded|weekly limit|daily limit|reset at|resets at/.test(s)) return 'quota'
  if (/rate.?limit|too many requests|429/.test(s)) return 'rate_limited'
  if (/context.?length|prompt is too long|too many tokens|maximum context|input.?too.?large|token limit/.test(s)) return 'input_too_large'
  if (/\b(?:e_cli_version_unsupported|e_cli_flag_unsupported|e_cli_protocol_incompatible)\b|does not support this model; version \d|model requires a newer version of codex|does not support the app-server subcommand|requires .* version \d+\.\d+.* or newer/.test(s)) return 'cli_version'
  if (/model.?not.?found|model.?unavailable|unsupported model|\bmodel\b.*does not exist|does not exist.*\bmodel\b|\bmodel not exist\.?/.test(s)) return 'model_unavailable'
  if (/overloaded|529|service unavailable|503|capacity/.test(s)) return 'overloaded'
  if (/invalid.?request|invalid_argument|\(code 400\)|400 bad request|-32602|unable to process input image|could not process image|unsupported image|invalid image|image header format|expansion limit|image_type_mismatch|model_does_not_support_images|e_unsupported_media|unknown option|unrecognized option|unrecognized subcommand|invalid subcommand|unexpected argument|unknown flag|flag provided but not defined/.test(s)) return 'invalid_request'
  if (/requested entity was not found|not_found \(code 404\)|internal \(code 500\)|deadline_exceeded|502 bad gateway|504 gateway|transport error/.test(s)) return 'provider'
  if (/exit|crashed|terminated|eof|broken pipe|epipe|stdout closed|stdin closed|connection closed|out of memory|heap limit/.test(s)) return 'runtime_exited'
  return 'unknown'
}

/** TurnOutcome (OAR `TurnOutcome`): completed | aborted | failed{failure,reason,...}. */
export const TurnOutcomeSchema = z.discriminatedUnion('kind', [
  looseObject({ kind: z.literal('completed'), structuredOutput: z.json().optional() }),
  looseObject({ kind: z.literal('aborted') }),
  looseObject({
    kind: z.literal('failed'),
    /** Classes added by a newer 1.x peer decode as `unknown` (open vocabulary, version.ts rule 4). */
    failure: FailureClassSchema.or(z.string().min(1).max(60).transform((): 'unknown' => 'unknown')),
    reason: z.string().max(8_000),
    status: z.number().int().optional(),
    /** quota: when the quota resets. */
    resetsAt: IsoInstant.optional(),
    /** auth: was the credential missing or rejected. */
    credential: z.enum(['missing', 'rejected']).optional(),
  }),
])
export type TurnOutcome = z.infer<typeof TurnOutcomeSchema>
