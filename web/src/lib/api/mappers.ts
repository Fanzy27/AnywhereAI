/**
 * Hub wire shapes -> the UI types in data/types.ts. Pure functions (no React, no zod), unit-tested by scripts/live-api.mjs.
 * Hub shapes: GET /devices, /agents, /sessions (server/core/src/http/server.ts); SessionMeta in packages/protocol/src/session.ts.
 */
import type { Agent, AgentState, Device, DeviceState, InboxItem, Platform, Session, Task, TaskState, Tier } from '../../data/types'
import type { SessionMeta } from './protocol'
import { inboxItemKey, type InboxPending } from './inbox'
import { candidateCardsOf, failedTaskCandidatesOf, type ExtractionInboxData } from './extraction'

const PLATFORMS: readonly Platform[] = ['macos', 'windows', 'linux', 'android', 'ios', 'web']
/** Tool tiers a device may declare in `node.hello`; anything else is dropped instead of being shown as a guess. */
const TIERS: readonly Tier[] = ['read', 'act', 'control', 'never']
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const iso = (ms: number | undefined): string => new Date(ms ?? 0).toISOString()

export interface HubDeviceMeta {
  transport?: string
  sshHost?: string
  relayedBy?: string
  remoteHostname?: string
  remoteHome?: string
  [k: string]: unknown
}
export interface HubAgent { id: string; deviceId: string; deviceName: string; deviceOnline: boolean; deviceMeta?: HubDeviceMeta; kind: string; name?: string; state: string; defaultPermission?: 'read' | 'write' | 'full'; engine?: { runtime?: string; version?: string; model?: string }; capabilities?: { fork?: 'native' | 'snapshot' | 'none'; compact?: boolean; steer?: boolean } }
/** `presence` / `tools` / `meta` are what the device declared in `node.hello` (GET /devices passes them through). */
export interface HubDevice { id: string; name: string; platform: string; createdAt: number; revoked: boolean; online: boolean; role?: 'device' | 'client'; clientKind?: string; lastUsedAt?: number; presence?: { state?: string; lastActivityAt?: number; focusApp?: string; battery?: number; active?: boolean } | null; tools?: { name?: string; tier?: string; description?: string }[]; agents: unknown[]; meta?: HubDeviceMeta }

/** Session fields the hub owns that are not part of the demo `Session` shape (data/types.ts belongs to the chat track). */
export type SessionTitleSource = 'default' | 'auto' | 'user' | 'engine'
export interface SessionExtras { model?: string; effort?: string; titleSource?: SessionTitleSource; pendingCount?: number; lastTurnReason?: 'done' | 'cancelled' | 'error' | 'overflow' }
export type MappedSession = Session & SessionExtras

/** Declared tools as the UI `Device` can hold them (`{name, tier}`); unknown/blank entries are dropped. */
export function mapTools(raw: unknown): { name: string; tier: Tier }[] {
  if (!Array.isArray(raw)) return []
  const out: { name: string; tier: Tier }[] = []
  for (const t of raw) {
    if (!isObj(t)) continue
    const name = str(t.name), tier = str(t.tier)
    if (!name || !tier || !(TIERS as readonly string[]).includes(tier)) continue
    out.push({ name, tier: tier as Tier })
  }
  return out
}

/** A revoked device is gone from the UI list (Settings keeps it out; the hub keeps it for audit). */
export function mapDevice(d: HubDevice): Device {
  const p = isObj(d.presence) ? d.presence : {}
  const presenceState = str(p.state)
  const state: DeviceState = !d.online ? 'offline' : presenceState === 'intermittent' ? 'intermittent' : 'online'
  const platform = (PLATFORMS as readonly string[]).includes(d.platform) ? (d.platform as Platform) : 'linux'
  return {
    id: d.id, name: d.name, platform, state, active: d.online && p.active === true,
    ...(num(p.battery) !== undefined ? { battery: num(p.battery)! } : {}),
    lastSeen: iso(num(p.lastActivityAt) ?? d.createdAt),    // the hub keeps no `last seen`; presence activity, else the pairing time
    ...(str(p.focusApp) ? { focusApp: str(p.focusApp)! } : {}),
    tools: mapTools(d.tools),                                 // declared in node.hello; [] = the device declared none
  }
}

const READINESS: Record<string, AgentState> = { ready: 'idle', busy: 'working', offline: 'offline', needs_login: 'blocked', unavailable: 'offline' }
/** Agent identifiers in the protocol are unique within a device. UI identifiers span devices. */
export const uiAgentId = (deviceId: string | null | undefined, agentId: string): string => deviceId ? `${deviceId}:${agentId}` : agentId
export const wireAgentId = (deviceId: string, uiId: string): string => uiId.startsWith(deviceId + ':') ? uiId.slice(deviceId.length + 1) : uiId
export function mapAgent(a: HubAgent): Agent {
  const rt = a.engine?.runtime ?? 'agent'
  const kind: Agent['kind'] = a.kind === 'device-bot' ? 'device-bot' : a.kind === 'external' ? 'external' : a.kind === 'server-bot' ? 'server-bot' : a.kind === 'super' ? 'super' : 'cli'
  return {
    id: uiAgentId(a.deviceId, a.id), name: a.name ?? rt, role: [a.deviceName, rt, a.engine?.version].filter(Boolean).join(' '), kind, deviceId: a.deviceId, ...(a.deviceName ? { deviceName: a.deviceName } : {}),
    // Older/partial `/agents` payloads omit deviceOnline; only an explicit false means offline.
    state: a.deviceOnline === false ? 'offline' : (READINESS[a.state] ?? 'idle'),
    ...(a.defaultPermission ? { defaultPermission: a.defaultPermission } : {}),
    // Display-only: the model the device says the agent currently runs. The *switchable* choices come from
    // `useAgentCatalog` (GET /agents/:id/catalog), never from this field.
    model: a.engine?.model ?? rt, tokensToday: 0, docScope: { read: '*', write: '' },
    ...(a.capabilities?.fork ? { fork: a.capabilities.fork } : {}),
    ...(a.capabilities?.compact !== undefined ? { compact: a.capabilities.compact } : {}),
    ...(a.capabilities?.steer !== undefined ? { steer: a.capabilities.steer } : {}),
  }
}

/** Hub session -> UI session. An untitled hub session maps to '' (the UI decides how to name it); new hub fields ride along. */
export function mapSession(s: SessionMeta): MappedSession {
  return {
    id: s.id, agentId: uiAgentId(s.deviceId, s.agentId), title: s.title ?? '', ...(s.cwd ? { cwd: s.cwd } : {}), ...(s.engineRef ? { engineRef: s.engineRef } : {}),
    noProject: s.noProject ?? false, state: s.state, startedBy: s.startedBy, writes: s.writes, permissionMode: s.permissionMode ?? (s.writes ? 'write' : 'read'), ...(s.taskId ? { taskId: s.taskId } : {}),
    lastAt: iso(s.lastAt ?? s.createdAt), ...(s.queued ? { queued: s.queued } : {}),
    ...(s.model ? { model: s.model } : {}), ...(s.effort ? { effort: s.effort } : {}),
    ...(s.titleSource ? { titleSource: s.titleSource } : {}), ...(typeof s.pendingCount === 'number' ? { pendingCount: s.pendingCount } : {}), ...(s.lastTurnReason ? { lastTurnReason: s.lastTurnReason } : {}),
    ...(s.privacy ? { privacy: s.privacy } : {}),
    ...(s.lastPreview && (!s.privacy || s.privacy === 'normal') ? { lastPreview: s.lastPreview } : {}),
  }
}

/** List filters: hub-internal fork sessions never reach the UI. */
export const visibleSession = (s: SessionMeta): boolean => s.kind !== 'ask-fork'

const TASK_STATES: readonly TaskState[] = ['queued', 'running', 'paused', 'manual', 'waiting_user', 'waiting_device', 'review', 'done', 'failed', 'cancelled']
const ACTIVE_SESSION_STATES = new Set<Session['state']>(['running', 'waiting_user', 'queued'])
const ACTIVE_TASK_STATES = new Set<TaskState>(['queued', 'running', 'waiting_user', 'waiting_device'])

export type MappedTask = Task & { sessionIds?: string[] }

/** Core `Task` (GET /api/v1/tasks) -> UI `Task`. Malformed rows are dropped. */
export function mapTask(raw: unknown): MappedTask | null {
  if (!isObj(raw)) return null
  const id = str(raw.id), title = str(raw.title)
  if (!id || !title) return null
  const state = str(raw.state)
  if (!state || !(TASK_STATES as readonly string[]).includes(state)) return null
  const deviceId = str(raw.deviceId)
  const rawAgentId = typeof raw.agentId === 'string' ? raw.agentId : ''
  const agentId = deviceId && rawAgentId && !rawAgentId.startsWith(deviceId + ':') ? uiAgentId(deviceId, rawAgentId) : rawAgentId
  const startedAt = typeof raw.startedAt === 'string' && raw.startedAt
    ? raw.startedAt
    : iso(num(raw.startedAt))
  const doneWhen = Array.isArray(raw.doneWhen) ? raw.doneWhen.filter((x): x is string => typeof x === 'string' && x.length > 0) : []
  const sessionIds = Array.isArray(raw.sessionIds) ? raw.sessionIds.filter((x): x is string => typeof x === 'string' && x.length > 0) : undefined
  return {
    id,
    title,
    goal: typeof raw.goal === 'string' ? raw.goal : '',
    state: state as TaskState,
    agentId,
    ...(deviceId ? { deviceId } : {}),
    ...(str(raw.proposalId) ? { proposalId: str(raw.proposalId)! } : {}),
    ...(num(raw.progress) !== undefined ? { progress: Math.max(0, Math.min(1, num(raw.progress)!)) } : {}),
    startedAt,
    doneWhen,
    ...(typeof raw.result === 'string' && raw.result ? { result: raw.result } : {}),
    ...(sessionIds?.length ? { sessionIds } : {}),
  }
}

export function parseTasks(raw: unknown): MappedTask[] {
  const list = Array.isArray(raw) ? raw : isObj(raw) && Array.isArray(raw.tasks) ? raw.tasks : null
  if (!list) return []
  const out: MappedTask[] = []
  for (const item of list) {
    const t = mapTask(item)
    if (t) out.push(t)
  }
  return out
}

/** Merge Core tasks with active non-archived live sessions so WidgetRunning & Console reflect all live work. */
export function mergeLiveTasks(tasks: readonly MappedTask[], sessions: readonly Session[], agents: readonly Agent[]): Task[] {
  const coveredSessions = new Set<string>()
  const coveredTaskIds = new Set<string>()
  for (const tk of tasks) {
    if (ACTIVE_TASK_STATES.has(tk.state)) {
      coveredTaskIds.add(tk.id)
      for (const sid of tk.sessionIds ?? []) coveredSessions.add(sid)
    }
  }
  const out: Task[] = [...tasks]
  for (const s of sessions) {
    if (s.state === 'archived' || !ACTIVE_SESSION_STATES.has(s.state)) continue
    if (coveredSessions.has(s.id) || (s.taskId && coveredTaskIds.has(s.taskId))) continue
    const agent = agents.find((a) => a.id === s.agentId)
    out.push({
      id: s.id,
      title: s.title?.trim() || agent?.name || s.id,
      goal: s.cwd ?? '',
      state: s.state === 'waiting_user' ? 'waiting_user' : s.state === 'queued' ? 'queued' : 'running',
      agentId: s.agentId,
      ...(agent?.deviceId ? { deviceId: agent.deviceId } : {}),
      startedAt: s.lastAt,
      doneWhen: [],
    })
  }
  return out
}

/** Derive live `agent.state` (`working` / `waiting_user` / `idle`) and `agent.doing` from active sessions & tasks. */
export function deriveLiveAgents(agents: readonly Agent[], sessions: readonly Session[], tasks: readonly Task[]): Agent[] {
  return agents.map((a) => {
    if (a.state === 'offline') return a
    const agentSessions = sessions.filter((s) => s.agentId === a.id && s.state !== 'archived')
    const agentTasks = tasks.filter((t) => t.agentId === a.id && ACTIVE_TASK_STATES.has(t.state))
    const waitSess = agentSessions.find((s) => s.state === 'waiting_user' || (s.pendingCount ?? 0) > 0)
    const waitTask = agentTasks.find((t) => t.state === 'waiting_user')
    if (waitSess || waitTask) {
      const doing = waitTask?.title || waitSess?.title?.trim() || a.doing
      return { ...a, state: 'waiting_user', ...(doing ? { doing } : {}) }
    }
    const workSess = agentSessions.find((s) => s.state === 'running' || s.state === 'queued')
    const workTask = agentTasks.find((t) => t.state === 'running' || t.state === 'queued' || t.state === 'waiting_device')
    if (workSess || workTask) {
      const doing = workTask?.title || workSess?.title?.trim() || a.doing
      return { ...a, state: 'working', ...(doing ? { doing } : {}) }
    }
    if (a.state === 'blocked') return a
    return { ...a, state: 'idle', doing: undefined }
  })
}

/** Combine live inbox pending approvals/questions + extraction proposals/candidates/acceptances into Home/Badge InboxItems. */
export function mapLiveInbox(pending: readonly InboxPending[], ext: ExtractionInboxData): InboxItem[] {
  const out: InboxItem[] = []
  for (const p of pending) {
    const at = iso(p.askedAt || 0)
    const agentId = p.deviceId && p.agentId ? uiAgentId(p.deviceId, p.agentId) : p.agentId
    out.push({
      id: `dec:${inboxItemKey(p)}`,
      kind: p.kind === 'question' ? 'question' : 'confirm',
      urgency: 'blocking',
      title: p.title?.trim() || p.action || p.detail || p.requestId,
      why: p.action ?? p.detail ?? '',
      impact: [],
      external: false,
      reversible: true,
      confidence: 'sure',
      source: { source: p.title?.trim() || p.agentId || 'session', at, quote: p.action ?? p.detail ?? '' },
      createdAt: at,
      agentId,
    })
  }
  for (const pr of ext.proposals) {
    const at = iso(pr.createdAt || 0)
    const agentId = pr.target.deviceId && pr.target.agentId ? uiAgentId(pr.target.deviceId, pr.target.agentId) : (pr.target.agentId ?? '')
    out.push({
      id: `prop:${pr.id}`,
      kind: 'proposal',
      urgency: pr.risk === 'high' ? 'blocking' : 'pending',
      title: pr.title,
      why: pr.goal || '',
      impact: pr.sideEffects.map((s) => s.detail).filter(Boolean),
      external: pr.sideEffects.some((s) => s.kind === 'external_send' || s.kind === 'spend' || s.kind === 'delete'),
      reversible: !pr.sideEffects.some((s) => s.kind === 'external_send' || s.kind === 'delete'),
      confidence: 'likely',
      source: { source: pr.target.agentId ?? 'anywhere', at, quote: pr.goal || '' },
      createdAt: at,
      agentId,
    })
  }
  for (const c of [...candidateCardsOf(ext), ...failedTaskCandidatesOf(ext)]) {
    const at = iso(c.createdAt || 0)
    out.push({
      id: `cand:${c.id}`,
      kind: 'suggestion',
      urgency: c.status === 'needs_review' ? 'blocking' : 'pending',
      title: c.title,
      why: c.decisionReason ?? c.evidence[0]?.quote ?? '',
      impact: [],
      external: false,
      reversible: true,
      confidence: c.confidence >= 0.8 ? 'sure' : c.confidence >= 0.5 ? 'likely' : 'unsure',
      source: { source: c.sourceId, at, quote: c.evidence[0]?.quote ?? '' },
      createdAt: at,
      agentId: '',
    })
  }
  for (const a of ext.acceptances) {
    const at = iso(a.createdAt || 0)
    out.push({
      id: `acc:${a.id}`,
      kind: 'confirm',
      urgency: 'pending',
      title: a.summary?.trim() || a.proposalId,
      why: '',
      impact: [],
      external: false,
      reversible: true,
      confidence: 'sure',
      source: { source: a.proposalId, at, quote: a.summary ?? '' },
      createdAt: at,
      agentId: '',
    })
  }
  return out
}
