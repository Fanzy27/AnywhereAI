import { toolArgsOf, toolSemantic, type ToolNode } from '../../lib/agentEvents'

export type ParsedProjectToolReceipt =
  | {
      kind: 'anywhere_dispatch'
      projectId?: string
      projectRef?: string
      botSessionId?: string
      goal?: string
    }
  | {
      kind: 'bot_route'
      action: 'new' | 'reuse'
      sessionId?: string
      agentRef?: string
      deviceId?: string
      title?: string
    }
  | {
      kind: 'anywhere_send'
      action: 'new' | 'reuse'
      sessionId?: string
      agentRef?: string
      deviceId?: string
      title?: string
      projectId?: string
      projectRef?: string
      cwd?: string
    }

function tryJson(raw: string | undefined): Record<string, unknown> | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return undefined
  try {
    const v: unknown = JSON.parse(trimmed)
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

export function canonicalAnywhereToolName(
  n: Pick<ToolNode, 'name' | 'rawTool' | 'server' | 'input' | 'kind' | 'locations'>,
): string | undefined {
  const sem = toolSemantic(n as ToolNode)
  if (sem.category === 'mcp' && sem.mcp?.server === 'anywhere' && sem.mcp.tool) {
    return sem.mcp.tool
  }
  for (const cand of [n.rawTool, n.name]) {
    if (!cand) continue
    if (cand.startsWith('mcp__anywhere__')) return cand.slice('mcp__anywhere__'.length)
    if (cand === 'project_dispatch' || cand === 'agent_send' || cand === 'session_open') return cand
  }
  return undefined
}

export function parseProjectToolReceipt(
  n: Pick<ToolNode, 'name' | 'rawTool' | 'server' | 'input' | 'output' | 'kind' | 'locations'>,
  opts: { isProjectBotSession: boolean; isAnywhereSession: boolean },
): ParsedProjectToolReceipt | null {
  const tool = canonicalAnywhereToolName(n)
  if (!tool) return null
  const inArgs = toolArgsOf(n as ToolNode).args
  const outObj = tryJson(n.output)

  if (tool === 'project_dispatch' && opts.isAnywhereSession) {
    const inProject = str(inArgs?.project) ?? str(inArgs?.project_id)
    return {
      kind: 'anywhere_dispatch',
      projectId: str(outObj?.project_id) ?? str(outObj?.projectId) ?? str(inArgs?.project_id) ?? inProject,
      projectRef: str(outObj?.project_name) ?? inProject,
      botSessionId: str(outObj?.bot_session_id) ?? str(outObj?.botSessionId),
      goal: str(inArgs?.goal) ?? str(outObj?.goal),
    }
  }

  if ((tool === 'agent_send' || tool === 'session_open') && (opts.isProjectBotSession || opts.isAnywhereSession)) {
    const rawInSession = str(inArgs?.session)
    const isExplicitNew = rawInSession === 'new'
    const newSession = tool === 'session_open' || isExplicitNew || outObj?.new_session === true || outObj?.created === true
    const resolvedSessionId = str(outObj?.session_id) ?? str(outObj?.sessionId) ?? (isExplicitNew ? undefined : rawInSession)
    const agentRef = str(outObj?.agent_id) ?? str(inArgs?.agent)
    const deviceObj = outObj?.device && typeof outObj.device === 'object' && !Array.isArray(outObj.device)
      ? (outObj.device as Record<string, unknown>)
      : undefined
    const deviceId =
      str(deviceObj?.id)
      ?? str(outObj?.device_id)
      ?? str(outObj?.deviceId)
      ?? str(inArgs?.device)
    const title = str(outObj?.title) ?? str(inArgs?.title)
    if (opts.isProjectBotSession) {
      return {
        kind: 'bot_route',
        action: newSession ? 'new' : 'reuse',
        sessionId: resolvedSessionId,
        agentRef,
        deviceId,
        title,
      }
    }
    return {
      kind: 'anywhere_send',
      action: newSession ? 'new' : 'reuse',
      sessionId: resolvedSessionId,
      agentRef,
      deviceId,
      title,
      projectId: str(outObj?.project_id) ?? str(outObj?.projectId) ?? str(inArgs?.project_id),
      projectRef: str(outObj?.project_name) ?? str(inArgs?.project),
      cwd: str(outObj?.cwd) ?? str(inArgs?.cwd),
    }
  }

  return null
}
