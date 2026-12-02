/**
 * Display-only helper for extracting a human-readable label from a tool call's structured input
 * when an authoritative runtime `task_started` event references a `tool_use_id` / `toolCallId`
 * without repeating its own `description`.
 *
 * IMPORTANT: Background task existence, liveness, persistence, and completion MUST come strictly
 * from authoritative runtime protocol declarations (`system:task_started` / `task_updated` /
 * `task_notification` / `background_tasks_changed`, ACP `sessionUpdate: task_started|task_updated|task_ended`,
 * Codex `thread/started` / `turn/completed`, OAR record stream `task_*`, DSH `subagent-start`/`end`).
 * Never infer background task creation or termination from tool names, tool inputs, command stdout,
 * log text, or transcript step text.
 */

function asObj(v: unknown): Record<string, unknown> | undefined {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>
  if (typeof v === 'string' && v.trim().startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(v)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    } catch { /* ignore */ }
  }
  return undefined
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
}

/**
 * Pure display-label fallback extracted from a tool call's structured input (`description`, `command`,
 * `CommandLine`, or `prompt`). Only ever attached to an already-authoritative `task_started` event via
 * matching `toolCallId` / `tool_use_id`; never used to decide task existence, backgroundness, or lifecycle.
 */
export function extractToolCallDescription(rawInput: unknown): string | undefined {
  const input = asObj(rawInput)
  const desc = str(input?.['description'])
    ?? str(input?.['command'])
    ?? str(input?.['CommandLine'])
    ?? str(input?.['prompt'])?.slice(0, 200)
  return desc ? desc.slice(0, 500) : undefined
}
