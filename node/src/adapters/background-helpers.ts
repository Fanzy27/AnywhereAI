/**
 * Shared agent-agnostic helpers for recognizing background tasks, monitors, async shell commands,
 * and stop/completion signals across Claude SDK, Claude CLI, ACP dialects, and external importers.
 */
import type { BackgroundTaskType } from '@anywhereai/protocol'

export interface BackgroundToolHint {
  callId: string
  tool: string
  taskType: BackgroundTaskType
  nativeType?: string
  description?: string
  persistent?: boolean
}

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

/** Detect whether a `tool_call_started` represents a background launcher (Monitor, Bash/Agent with run_in_background, Antigravity async run_command, etc.). */
export function detectBackgroundToolLaunch(callId: string, tool: string, rawInput: unknown): BackgroundToolHint | undefined {
  const lower = tool.trim().toLowerCase()
  const input = asObj(rawInput)
  const desc = str(input?.['description']) ?? str(input?.['command']) ?? str(input?.['CommandLine']) ?? str(input?.['prompt'])?.slice(0, 200)

  if (lower === 'monitor' || lower.endsWith('__monitor') || lower.endsWith(':monitor')) {
    return {
      callId,
      tool,
      taskType: 'tool',
      nativeType: 'monitor',
      ...(desc ? { description: desc.slice(0, 500) } : {}),
      ...(input?.['persistent'] === true ? { persistent: true } : {}),
    }
  }

  const runInBg =
    input?.['run_in_background'] === true
    || input?.['background'] === true
    || input?.['async'] === true
    || (typeof input?.['WaitMsBeforeAsync'] === 'number' && input['WaitMsBeforeAsync'] >= 0)

  if (!runInBg) return undefined

  if (lower === 'agent' || lower === 'task' || lower.includes('subagent') || lower.includes('agent')) {
    return {
      callId,
      tool,
      taskType: 'agent',
      nativeType: 'local_agent',
      ...(desc ? { description: desc.slice(0, 500) } : {}),
    }
  }
  if (lower === 'workflow' || lower.includes('workflow')) {
    return {
      callId,
      tool,
      taskType: 'workflow',
      nativeType: 'workflow',
      ...(desc ? { description: desc.slice(0, 500) } : {}),
    }
  }
  return {
    callId,
    tool,
    taskType: 'shell',
    nativeType: 'local_bash',
    ...(desc ? { description: desc.slice(0, 500) } : {}),
  }
}

/** Detect whether a tool call explicitly stops a background task (`TaskStop`, `send_command_input(Terminate: true)`, etc.). */
export function detectBackgroundTaskStopCall(tool: string, rawInput: unknown): string | undefined {
  const lower = tool.trim().toLowerCase()
  const input = asObj(rawInput)
  if (lower === 'taskstop' || lower === 'task_stop' || lower === 'stop_task' || lower === 'cancel_task' || lower === 'kill_shell' || lower === 'killshell') {
    return str(input?.['task_id']) ?? str(input?.['taskId']) ?? str(input?.['shell_id']) ?? str(input?.['shellId']) ?? str(input?.['id'])
  }
  if (lower === 'send_command_input' && input?.['Terminate'] === true) {
    return str(input?.['CommandId']) ?? str(input?.['commandId'])
  }
  return undefined
}

/** Detect whether a tool call polls a background task (`command_status`, `TaskOutput`) and return its target task ID. */
export function detectBackgroundTaskPollCall(tool: string, rawInput: unknown): string | undefined {
  const lower = tool.trim().toLowerCase()
  const input = asObj(rawInput)
  if (lower === 'command_status' || lower === 'taskoutput' || lower === 'task_output' || lower === 'bashoutput' || lower === 'bash_output') {
    return str(input?.['CommandId']) ?? str(input?.['commandId']) ?? str(input?.['task_id']) ?? str(input?.['taskId']) ?? str(input?.['bash_id']) ?? str(input?.['shell_id'])
  }
  return undefined
}

/** Extract a background task ID from structured output or common CLI tool_result text (`Task ID: ...`, `Command ID: ...`, `Monitor started (id: ...)`). */
export function extractBackgroundTaskIdFromResult(rawOutput: unknown, text?: string): string | undefined {
  const obj = asObj(rawOutput)
  if (obj) {
    for (const k of ['task_id', 'taskId', 'backgroundTaskId', 'background_task_id', 'commandId', 'CommandId', 'shell_id', 'shellId', 'monitor_id', 'monitorId']) {
      const v = str(obj[k])
      if (v && v.length <= 200) return v
    }
  }
  const searchText = (typeof text === 'string' && text.trim() !== '')
    ? text
    : typeof rawOutput === 'string' && rawOutput.trim() !== ''
      ? rawOutput
      : (str(obj?.['output']) ?? str(obj?.['stdout']) ?? str(obj?.['text']))
  if (typeof searchText === 'string' && searchText.trim() !== '') {
    const patterns = [
      /(?:task[_\s-]?id|background[_\s-]?task[_\s-]?id|monitor[_\s-]?id|command[_\s-]?id|shell[_\s-]?id)\s*[:=]\s*["'`]?([A-Za-z0-9._:/-]{3,128})["'`]?/i,
      /\bmonitor\s+started\b[^()\n]{0,60}\(\s*(?:id\s*[:=]\s*)?["'`]?([A-Za-z0-9._:/-]{3,128})["'`]?\s*\)/i,
      /\brunning\s+in\s+(?:the\s+)?background\b[^(\n]{0,80}\(\s*(?:task[_\s-]?id|id)\s*[:=]\s*["'`]?([A-Za-z0-9._:/-]{3,128})["'`]?\s*\)/i,
      /\brunning\s+in\s+(?:the\s+)?background\b[^\n]{0,80}\b(?:task[_\s-]?id|id)\s*[:=]\s*["'`]?([A-Za-z0-9._:/-]{3,128})["'`]?/i,
    ]
    for (const re of patterns) {
      const m = searchText.match(re)
      if (m?.[1]) return m[1]
    }
  }
  return undefined
}

/** Infer terminal status from a poll tool's result (`command_status` / `TaskOutput`). */
export function extractTerminalStatusFromPollResult(rawOutput: unknown, text?: string): 'completed' | 'failed' | 'stopped' | undefined {
  const obj = asObj(rawOutput)
  const rawStatus = str(obj?.['status']) ?? str(obj?.['Status'])
  if (rawStatus) {
    const u = rawStatus.toUpperCase()
    if (u === 'DONE' || u === 'COMPLETED' || u === 'FINISHED' || u === 'EXITED' || u === 'SUCCESS') return 'completed'
    if (u === 'FAILED' || u === 'ERROR') return 'failed'
    if (u === 'STOPPED' || u === 'KILLED' || u === 'CANCELLED' || u === 'TERMINATED') return 'stopped'
  }
  if (typeof text === 'string' && text !== '') {
    if (/\b(?:Status|status)\s*[:=]\s*(?:DONE|COMPLETED|EXITED|FINISHED)\b/.test(text)) return 'completed'
    if (/\b(?:Status|status)\s*[:=]\s*(?:FAILED|ERROR)\b/.test(text)) return 'failed'
    if (/\b(?:Status|status)\s*[:=]\s*(?:STOPPED|KILLED|TERMINATED|CANCELLED)\b/.test(text)) return 'stopped'
  }
  return undefined
}

/**
 * Parse a `<task-notification>...</task-notification>` XML block injected by Claude Code (and compatible harnesses).
 * Always reads `<status>` strictly BEFORE `<summary>` so status keywords inside summary text cannot misclassify!
 */
export function parseTaskNotificationXml(text: string): {
  taskId: string
  status?: 'completed' | 'failed' | 'stopped' | 'running'
  summary?: string
  toolUseId?: string
} | undefined {
  if (!text.includes('<task-notification')) return undefined
  const blockMatch = text.match(/<task-notification\b[^>]*>([\s\S]*?)<\/task-notification>/i)
  const body = blockMatch ? blockMatch[1]! : text
  const taskIdMatch = body.match(/<task-id>([^<]+)<\/task-id>/i)
  const taskId = taskIdMatch?.[1]?.trim()
  if (!taskId) return undefined

  // Read <status> BEFORE stripping or inspecting <summary>
  const statusTag = body.match(/<status>([^<]+)<\/status>/i)?.[1]?.trim().toLowerCase()
  let status: 'completed' | 'failed' | 'stopped' | 'running' | undefined
  if (statusTag === 'completed' || statusTag === 'done' || statusTag === 'finished' || statusTag === 'success') status = 'completed'
  else if (statusTag === 'failed' || statusTag === 'error') status = 'failed'
  else if (statusTag === 'stopped' || statusTag === 'killed' || statusTag === 'cancelled' || statusTag === 'terminated') status = 'stopped'
  else if (statusTag === 'running' || statusTag === 'in_progress' || statusTag === 'event' || statusTag === 'update') status = 'running'

  const summary = body.match(/<summary>([\s\S]*?)<\/summary>/i)?.[1]?.trim()
  const toolUseId = body.match(/<tool-use-id>([^<]+)<\/tool-use-id>/i)?.[1]?.trim()
  return {
    taskId,
    ...(status ? { status } : {}),
    ...(summary ? { summary: summary.slice(0, 2_000) } : {}),
    ...(toolUseId ? { toolUseId } : {}),
  }
}
