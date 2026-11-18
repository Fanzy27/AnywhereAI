/**
 * Adapter contract for connecting other agents (Claude Code, Codex, DSH, generic ACP) + the front end's mock detection.
 * Spec and rationale: platform/docs/chat-agent-adapter.md (derived from docs/agent-chat-reference.md §3/§5; engine table
 * and permission-mode mapping follow DS-Bot's local-agents/engines.js, Apache-2.0).
 *
 * The real adapters run in the device node and talk to the hub via node.session.*; the web app only ever sees
 * `AgentEvent`s (lib/agentEvents.ts) and the detection results below.
 */
import type { AgentEvent, ApprovalDecision } from './agentEvents'

export type EngineKind = 'claude' | 'codex' | 'acp'
export type PermissionMode = 'read' | 'write' | 'full'
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export const EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']
export const PERMISSIONS: PermissionMode[] = ['read', 'write', 'full']

export type UserInput = { type: 'text'; text: string } | { type: 'image'; mime: string; data: string } | { type: 'file'; path: string }
export interface EngineSessionMeta { engineRef: string; cwd?: string; title?: string; lastAt?: string }
export interface ModelInfo { id: string; name: string; window?: number }

export interface AgentAdapter {
  readonly kind: EngineKind
  detect(): Promise<{ found: boolean; path?: string; version?: string; signedIn?: 'yes' | 'no' | 'unknown' }>
  listModels(): Promise<ModelInfo[]>
  listSessions?(cwd?: string): Promise<EngineSessionMeta[]>
  open(a: { cwd: string; engineRef?: string; mode: PermissionMode; model?: string; effort?: Effort }): Promise<{ engineRef: string }>
  close(engineRef: string): Promise<void>
  prompt(engineRef: string, input: UserInput[]): Promise<void>
  steer?(engineRef: string, input: UserInput[]): Promise<boolean>
  cancel(engineRef: string): Promise<void>
  setMode(engineRef: string, mode: PermissionMode): Promise<void>
  setModel?(engineRef: string, model: string): Promise<void>
  answerApproval(requestId: string, decision: ApprovalDecision): void
  answerQuestion?(requestId: string, answers: Record<string, string>): void
  compact?(engineRef: string): Promise<void>
  events: AsyncIterable<AgentEvent>
}

/** Static description of an engine the platform knows how to drive. */
export interface EngineSpec {
  id: string
  kind: EngineKind
  name: string
  command: string                   // what the node looks for on PATH
  loginHint: string                 // shown when sign-in is needed
  modes: Record<PermissionMode, string>   // our 3 levels → the engine's own mode id
  efforts: boolean
  models: ModelInfo[]
}
export const ENGINES: EngineSpec[] = [
  { id: 'claude-code', kind: 'claude', name: 'Claude Code', command: 'claude', loginHint: 'claude  →  /login', modes: { read: 'plan', write: 'acceptEdits', full: 'bypassPermissions' }, efforts: true,
    models: [{ id: 'claude-opus-5.5', name: 'Opus 5.5', window: 200000 }, { id: 'claude-sonnet-5', name: 'Sonnet 5', window: 200000 }, { id: 'claude-sonnet-4.6', name: 'Sonnet 4.6', window: 200000 }] },
  { id: 'codex', kind: 'codex', name: 'Codex', command: 'codex', loginHint: 'codex login', modes: { read: 'read-only', write: 'workspace-write', full: 'danger-full-access' }, efforts: true,
    models: [{ id: 'gpt-5.5', name: 'GPT-5.5', window: 400000 }, { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', window: 400000 }] },
  { id: 'dsh', kind: 'acp', name: 'DSH (DeepSeek Harness)', command: 'dsh', loginHint: 'dsh login', modes: { read: 'read-only', write: 'workspace-write', full: 'full-access' }, efforts: false,
    models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', window: 128000 }, { id: 'deepseek-v4', name: 'DeepSeek V4', window: 128000 }] },
  { id: 'acp', kind: 'acp', name: 'ACP', command: '<your-agent> --acp', loginHint: '', modes: { read: 'ask', write: 'accept-edits', full: 'bypass' }, efforts: false,
    models: [{ id: 'default', name: 'Agent default', window: 128000 }] },
]
/** Built-in agents (chief, extractor, research assistant) run on the platform gateway: model + effort are selectable, no CLI permission modes. */
export const PLATFORM_ENGINE: EngineSpec = { id: 'platform', kind: 'acp', name: 'Platform', command: '', loginHint: '', modes: { read: 'read', write: 'write', full: 'full' }, efforts: true,
  models: [{ id: 'claude-opus-5.5', name: 'Opus 5.5', window: 200000 }, { id: 'claude-sonnet-5', name: 'Sonnet 5', window: 200000 }, { id: 'claude-sonnet-4.6', name: 'Sonnet 4.6', window: 200000 }, { id: 'gpt-5.5', name: 'GPT-5.5', window: 400000 }, { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', window: 128000 }] }
export const engineById = (id: string) => ENGINES.find((e) => e.id === id)

/** Which engine an existing store Agent runs on (mock: by name/model; real: `Agent.engine`). */
export function engineOfAgent(a: { name: string; model: string; kind: string }): EngineSpec | undefined {
  const s = `${a.name} ${a.model}`.toLowerCase()
  if (s.includes('claude')) return engineById('claude-code')
  if (s.includes('codex')) return engineById('codex')
  if (s.includes('dsh')) return engineById('dsh')
  return a.kind === 'cli' ? engineById('acp') : undefined
}

export function modelsFor(a: { name: string; model: string; kind: string }): ModelInfo[] {
  const e = engineOfAgent(a)
  return e ? e.models : [{ id: a.model, name: a.model, window: 128000 }]
}

export type DetectState = 'ready' | 'needs_login' | 'missing' | 'unknown'
export interface DetectedEngine { engineId: string; state: DetectState; version?: string; path?: string }

/** Mock per-device detection (what `AgentAdapter.detect()` would report). Deterministic by device id. */
export function mockDetect(deviceId: string, platform: string): DetectedEngine[] {
  const win = platform === 'windows'
  const home = win ? 'C:\\Users\\me\\AppData\\Roaming\\npm\\' : '/usr/local/bin/'
  const ext = win ? '.cmd' : ''
  const mobile = platform === 'android' || platform === 'ios'
  if (mobile) return ENGINES.map((e) => ({ engineId: e.id, state: 'missing' as const }))
  const table: Record<string, Partial<Record<string, DetectedEngine['state']>>> = {
    dv_mac: { 'claude-code': 'ready', codex: 'needs_login', dsh: 'ready', acp: 'unknown' },
    dv_pc: { 'claude-code': 'missing', codex: 'ready', dsh: 'missing', acp: 'missing' },
  }
  const row = table[deviceId] ?? { 'claude-code': 'missing', codex: 'missing', dsh: 'missing', acp: 'missing' }
  const versions: Record<string, string> = { 'claude-code': '2.4.1', codex: '0.165.0', dsh: '1.8.0' }
  return ENGINES.map((e) => {
    const state = row[e.id] ?? 'missing'
    return { engineId: e.id, state, ...(state !== 'missing' && state !== 'unknown' ? { version: versions[e.id], path: home + e.command + ext } : {}) }
  })
}
