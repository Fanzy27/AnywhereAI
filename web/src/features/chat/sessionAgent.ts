import type { Agent, Device, Session } from '../../data/types'

const isBotAgentKind = (kind?: string): boolean => kind === 'super' || kind === 'server-bot'
const stripDeviceIdPrefix = (deviceId: string, id: string): string =>
  id.startsWith(`${deviceId}:`) ? id.slice(deviceId.length + 1) : id

/**
 * Resolve the Agent metadata for a selected session.
 *
 * When a Bot switches to a local CLI executor (`claude` / `codex`), `session.agentId` points at the
 * underlying host CLI while `session.botId` preserves Bot ownership — always prefer matching the owning
 * Bot (`botId` / `primarySessionId`) before falling back to `session.agentId`.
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
  if (session.botId) {
    const byBot = agents.find((a) => {
      if (a.primarySessionId && a.primarySessionId === session.id) return true
      if (a.botId && a.botId === session.botId) return true
      if (session.botId === 'chief' && a.kind === 'super') return true
      if (isBotAgentKind(a.kind)) {
        const raw = a.deviceId ? stripDeviceIdPrefix(a.deviceId, a.id) : a.id
        if (raw === session.botId) return true
      }
      return false
    })
    if (byBot) return { agent: byBot, registered: true }
  }
  const byPrimary = agents.find((a) => a.primarySessionId && a.primarySessionId === session.id)
  if (byPrimary) return { agent: byPrimary, registered: true }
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
