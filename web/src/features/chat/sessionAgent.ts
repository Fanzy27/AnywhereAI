import type { Agent, Device, Session } from '../../data/types'

/**
 * Resolve the Agent metadata for a selected session.
 *
 * When a session references an agent that is not currently present in the live `agents` list
 * (e.g. a discovered/imported external Cursor/CLI transcript, a disabled CLI, or a revoked/re-paired
 * device), synthesize a safe offline fallback Agent so the Chat pane renders the conversation
 * transcript + Inspector instead of a blank white screen.
 */
export function resolveSessionAgent(
  session: Session | undefined,
  agents: readonly Agent[],
  devices: readonly Device[],
): { agent: Agent | undefined; registered: boolean } {
  if (!session) return { agent: undefined, registered: false }
  const found = agents.find((a) => a.id === session.agentId)
  if (found) return { agent: found, registered: true }
  return { agent: buildFallbackSessionAgent(session, devices), registered: false }
}

export function buildFallbackSessionAgent(session: Session, devices: readonly Device[]): Agent {
  const colonIdx = session.agentId.indexOf(':')
  const parsedDeviceId = colonIdx > 0 ? session.agentId.slice(0, colonIdx) : null
  const rawAgentId = colonIdx > 0 ? session.agentId.slice(colonIdx + 1) : session.agentId
  const device = parsedDeviceId ? devices.find((d) => d.id === parsedDeviceId) : undefined
  const label = rawAgentId.trim() || 'Agent'
  const isChief = rawAgentId === 'chief' || rawAgentId === 'ag_chief'
  return {
    id: session.agentId,
    name: label,
    role: device ? `${device.name} ${label}` : label,
    kind: isChief ? 'super' : 'cli',
    deviceId: device?.id ?? parsedDeviceId,
    ...(device?.name ? { deviceName: device.name } : {}),
    ...(session.projectId ? { projectId: session.projectId } : {}),
    state: 'offline',
    ...(rawAgentId ? { runtime: rawAgentId } : {}),
    model: session.model ?? '',
    tokensToday: 0,
    docScope: { read: '', write: '' },
  }
}
