/** Structured tool errors for the Chief surface: `{ok:false, code, message, retryable, hint?, details?}` (super-agent-tools §4/§8). Own work. */
import { ProtocolError, isRetryable, type AgentToolError, type ErrorCode, type JsonValue } from '@anywhereai/protocol'

const HINTS: Partial<Record<string, string>> = {
  E_WRITE_LEASE_TAKEN: 'The directory already has a writer. Do not pre-empt: queue the work, open a read-only session (writes=false), or ask the user.',
  E_DEVICE_OFFLINE: 'The device is not connected. agent_digest still works offline; agent_ask(mode=auto) falls back to the digest. Retry later or ask the user.',
  E_FORK_UNSUPPORTED: "This agent cannot fork. Use mode 'snapshot' or 'digest', or 'auto' to pick the best available (the answer states mode_used).",
  E_INTERRUPT_UNSUPPORTED: 'This agent does not support mid-turn interrupt (steer=false). Use queue (when="after_turn"/"when_idle" or mode="queue"), read-only side-channel agent_ask, or explicit stop_and_send=true / agent_stop.',
  E_WAITING_LOOP: 'The target is waiting for the result of the session you are sending on behalf of. Do not message it; wait for the result.',
  E_BUDGET: 'Budget exhausted. Ask the user or defer the call.',
  E_PRIVATE: 'The target is private/sensitive: only its head metadata is readable. Ask the user.',
  E_TODO_CLOSED: 'The task is done or cancelled. Create a new task.',
  E_DEVICE_AMBIGUOUS: 'More than one device offers this agent id. Pass device=<id> (see details.candidates).',
  E_ASK_TIMEOUT: 'The question timed out (the fork/snapshot was reclaimed). Retry once or use mode=digest.',
  E_OUTCOME_UNKNOWN: 'The call may or may not have taken effect. Verify (agent_sessions / agent_digest) before retrying with a NEW request_id.',
  E_FORBIDDEN: 'Not allowed for this token or device permission tier. Ask the user.',
  E_RATE_LIMITED: 'Too many calls; slow down and retry after details.retryAfterMs.',
  E_AGENT_UNAVAILABLE: 'Executor/channel unavailable (infrastructure or auth issue, not a task bug). Do NOT repeatedly create new tasks; switch to another healthy executor or report once.',
  E_MODEL_UNSUPPORTED: 'The requested model is not supported by this agent. Check the agent catalog and choose a supported model instead of treating the agent as offline.',
  E_EFFORT_UNSUPPORTED: 'The requested reasoning effort is not supported by the selected model or agent. Choose a supported effort level from the agent catalog or omit effort.',
  E_ALREADY_LAUNCHED: 'This todo already has an active bound session/task. Inspect or continue that session instead of launching a duplicate task.',
}

export function toToolError(e: unknown, extra: { hint?: string; details?: JsonValue } = {}): AgentToolError {
  if (e instanceof ProtocolError) {
    const detailHint = e.details && typeof e.details === 'object' && !Array.isArray(e.details)
      && typeof (e.details as Record<string, unknown>)['hint'] === 'string'
      && String((e.details as Record<string, unknown>)['hint']).trim() !== ''
      ? String((e.details as Record<string, unknown>)['hint']).trim().slice(0, 1_000)
      : undefined
    const hint = extra.hint ?? detailHint ?? HINTS[e.code]
    const details = extra.details ?? e.details
    return { ok: false, code: e.code, message: e.message, retryable: isRetryable(e.code), ...(hint ? { hint } : {}), ...(details !== undefined ? { details } : {}) }
  }
  return { ok: false, code: 'E_INTERNAL', message: 'internal error', retryable: true }
}

export const fail = (code: ErrorCode, message: string, details?: JsonValue): ProtocolError => new ProtocolError(code, message, details)
