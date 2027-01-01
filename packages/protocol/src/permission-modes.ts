/**
 * Native permission modes of every agent engine AnywhereAI drives, and how they map to the platform's
 * three permission tiers (`read` | `write` | `full`). Own work.
 *
 * Why this file exists: the tier labels alone ("read-only / workspace write / full access") say nothing about
 * what the CLI actually runs with. Every adapter issues a concrete native mode (`--permission-mode
 * bypassPermissions`, Codex sandbox `danger-full-access`, ACP `session/set_mode auto`, …); the doc table, the
 * node adapters and the web labels all read this one mapping so they cannot drift apart.
 *
 * `fullMode` records how "no approval prompts" is achieved:
 *  - `native`              the engine has a native no-prompt mode (Claude, Codex, DSH, Gemini, …)
 *  - `client-auto-approve` the engine only has "safe commands" modes (Antigravity), so the platform must
 *                          answer `session/request_permission` itself; the launch flag is used when it is known
 *  - `unsupported`         the engine cannot suppress prompts — the platform shows an explicit warning
 */
import type { AgentModeDecl } from './commands.ts'

export type SessionPermissionTier = 'read' | 'write' | 'full'

export const SESSION_PERMISSION_TIERS: readonly SessionPermissionTier[] = ['read', 'write', 'full']

/** Platform-wide default permission tier for new sessions, projects, and agent dispatches. */
export const DEFAULT_SESSION_PERMISSION_TIER: SessionPermissionTier = 'full'

export function isSessionPermissionTier(value: unknown): value is SessionPermissionTier {
  return value === 'read' || value === 'write' || value === 'full'
}

export type FullModeMechanism = 'native' | 'client-auto-approve' | 'unsupported'

/** One native mode an engine advertises. `id` is the exact string the CLI/ACP client uses. */
export interface NativePermissionMode extends AgentModeDecl {
  /** Coarse tier this mode belongs to, when it is unambiguous. */
  tier?: SessionPermissionTier | undefined
}

export interface EnginePermissionCatalog {
  /** Adapter/engine id (`claude`, `codex`, `dsh`, or an ACP dialect id such as `antigravity`). */
  engine: string
  displayName: string
  /** Native mode id used when a session opens in each platform tier. */
  tierMode: Record<SessionPermissionTier, string>
  modes: readonly NativePermissionMode[]
  fullMode: FullModeMechanism
  /** Extra CLI flags/material needed to reach the tier (e.g. Antigravity's launch flag). */
  note?: string
}

const CLAUDE_CATALOG: EnginePermissionCatalog = {
  engine: 'claude',
  displayName: 'Claude Code',
  tierMode: { read: 'plan', write: 'acceptEdits', full: 'bypassPermissions' },
  fullMode: 'native',
  modes: [
    { id: 'default', label: 'Default', description: 'Ask before edits and commands', tier: 'write' },
    { id: 'acceptEdits', label: 'Accept Edits', description: 'Auto-approve file edits; commands still ask', tier: 'write' },
    { id: 'plan', label: 'Plan', description: 'Read-only planning, no file changes', tier: 'read' },
    { id: 'bypassPermissions', label: 'Bypass Permissions', description: 'No permission prompts (questions still wait for the user)', tier: 'full' },
  ],
}

const CODEX_CATALOG: EnginePermissionCatalog = {
  engine: 'codex',
  displayName: 'Codex',
  tierMode: { read: 'read-only', write: 'workspace-write', full: 'danger-full-access' },
  fullMode: 'native',
  note: 'Codex pairs the sandbox with an approval policy: read/workspace-write use on-request, danger-full-access uses never.',
  modes: [
    { id: 'read-only', label: 'Read Only', description: 'Read-only sandbox; edits and shell mutations blocked', tier: 'read' },
    { id: 'workspace-write', label: 'Workspace Write', description: 'Write inside the workspace; wider actions ask', tier: 'write' },
    { id: 'danger-full-access', label: 'Danger Full Access', description: 'Full file access with no approval prompts', tier: 'full' },
  ],
}

const DSH_CATALOG: EnginePermissionCatalog = {
  engine: 'dsh',
  displayName: 'DSH / Super Agent',
  tierMode: { read: 'read-only', write: 'workspace-write', full: 'danger-full-access' },
  fullMode: 'native',
  note: 'DSH applies these through the runtime sandbox mode (setSandboxMode / config sandbox).',
  modes: [
    { id: 'read-only', label: 'Read Only', description: 'Read-only sandbox', tier: 'read' },
    { id: 'workspace-write', label: 'Workspace Write', description: 'Write inside the workspace only', tier: 'write' },
    { id: 'danger-full-access', label: 'Danger Full Access', description: 'Full access, no sandbox', tier: 'full' },
  ],
}

const ANTIGRAVITY_CATALOG: EnginePermissionCatalog = {
  engine: 'antigravity',
  displayName: 'Antigravity',
  // Verified against agy 1.5.19/1.5.20/1.6.1: `accept-edits` auto-approves workspace edits while sending commands
  // to `session/request_permission`; `auto` requires the OS terminal sandbox and account rollout; `turbo` maps to
  // full access (`--dangerously-skip-permissions` + wire `accept-edits` / fallback `default` + platform auto-approve).
  tierMode: { read: 'default', write: 'auto', full: 'turbo' },
  fullMode: 'client-auto-approve',
  note: 'Antigravity exposes `default`, `accept-edits`, `auto`, and `plan` over ACP; `turbo` represents full access (launches with --dangerously-skip-permissions + ACP `accept-edits` with fallback to `default` + platform auto-approving session/request_permission, avoiding `auto` mode OS sandbox/rollout failures). Question-style interaction_* requests always reach the user.',
  modes: [
    { id: 'default', label: 'Default', description: 'Ask before edits and commands', tier: 'write' },
    { id: 'accept-edits', label: 'Accept Edits', description: 'Approve file edits; every command still asks', tier: 'write' },
    { id: 'auto', label: 'Auto', description: 'Approve edits and safe commands; ask before irreversible actions', tier: 'write' },
    { id: 'plan', label: 'Plan', description: 'Plan carefully before executing', tier: 'read' },
    { id: 'turbo', label: 'Turbo', description: 'Run all commands without restrictions', tier: 'full' },
  ],
}

const GEMINI_CATALOG: EnginePermissionCatalog = {
  engine: 'gemini',
  displayName: 'Gemini CLI',
  tierMode: { read: 'plan', write: 'autoEdit', full: 'yolo' },
  fullMode: 'native',
  modes: [
    { id: 'default', label: 'Default', description: 'Ask before changes', tier: 'write' },
    { id: 'autoEdit', label: 'Auto Edit', description: 'Auto-approve edits', tier: 'write' },
    { id: 'yolo', label: 'YOLO', description: 'No approval prompts', tier: 'full' },
    { id: 'plan', label: 'Plan', description: 'Read-only planning', tier: 'read' },
  ],
}

const CURSOR_CATALOG: EnginePermissionCatalog = {
  engine: 'cursor',
  displayName: 'Cursor Agent',
  // Verified against cursor-agent 2026.12.01 ACP: wire modes are `agent`, `plan`, `ask`.
  // Full access (`yolo`) runs wire mode `agent` + platform auto-approving `session/request_permission`
  // while keeping AskQuestion requests (`cursor/ask_question` or `__ask_question_skip__`) interactive.
  tierMode: { read: 'plan', write: 'agent', full: 'yolo' },
  fullMode: 'client-auto-approve',
  note: 'Cursor ACP exposes `ask` (read-only Q&A), `plan` (read-only planning), and `agent` (tool access); `yolo` represents full access (wire mode `agent` + platform auto-approving permission requests). Questions always reach the user.',
  modes: [
    { id: 'ask', label: 'Ask', description: 'Q&A mode - no edits or command execution', tier: 'read' },
    { id: 'plan', label: 'Plan', description: 'Read-only mode for planning and designing before implementation', tier: 'read' },
    { id: 'agent', label: 'Agent', description: 'Full agent capabilities with tool access', tier: 'write' },
    { id: 'yolo', label: 'Full Access', description: 'Run tools and commands without approval prompts', tier: 'full' },
  ],
}

const CODEBUDDY_CATALOG: EnginePermissionCatalog = {
  engine: 'codebuddy',
  displayName: 'CodeBuddy',
  // Verified against codebuddy 2.183/2.184 `--permission-mode` choices: acceptEdits, bypassPermissions, default, plan, dontAsk, auto.
  tierMode: { read: 'plan', write: 'acceptEdits', full: 'bypassPermissions' },
  fullMode: 'native',
  modes: [
    { id: 'default', label: 'Default', description: 'Ask before edits and commands', tier: 'write' },
    { id: 'acceptEdits', label: 'Accept Edits', description: 'Auto-approve file edits; commands still ask', tier: 'write' },
    { id: 'plan', label: 'Plan', description: 'Read-only planning, no file changes', tier: 'read' },
    { id: 'auto', label: 'Auto', description: 'Automatic safety approval', tier: 'write' },
    { id: 'bypassPermissions', label: 'Bypass Permissions', description: 'Skip permission prompts', tier: 'full' },
  ],
}

const KIMI_CATALOG: EnginePermissionCatalog = {
  engine: 'kimi',
  displayName: 'Kimi CLI',
  tierMode: { read: 'default', write: 'yolo', full: 'auto' },
  fullMode: 'native',
  modes: [
    { id: 'default', label: 'Default', description: 'Ask before changes', tier: 'read' },
    { id: 'yolo', label: 'Auto', description: 'Approve edits; ask before risky commands', tier: 'write' },
    { id: 'auto', label: 'Full Access', description: 'No approval prompts', tier: 'full' },
  ],
}

const QWEN_CODE_CATALOG: EnginePermissionCatalog = {
  engine: 'qwen-code',
  displayName: 'Qwen Code',
  tierMode: { read: 'default', write: 'auto-edit', full: 'yolo' },
  fullMode: 'native',
  modes: [
    { id: 'default', label: 'Default', description: 'Ask before changes', tier: 'read' },
    { id: 'auto-edit', label: 'Auto Edit', description: 'Auto-approve file edits', tier: 'write' },
    { id: 'auto', label: 'Auto', description: 'Automatic safety approval', tier: 'write' },
    { id: 'yolo', label: 'Full Access', description: 'No approval prompts', tier: 'full' },
  ],
}

const GOOSE_CATALOG: EnginePermissionCatalog = {
  engine: 'goose',
  displayName: 'Goose',
  tierMode: { read: 'approve', write: 'smart_approve', full: 'auto' },
  fullMode: 'native',
  modes: [
    { id: 'approve', label: 'Approve', description: 'Ask before tool execution', tier: 'read' },
    { id: 'smart_approve', label: 'Smart Approve', description: 'Auto-approve safe tools', tier: 'write' },
    { id: 'auto', label: 'Auto', description: 'No approval prompts', tier: 'full' },
  ],
}

const HERMES_CATALOG: EnginePermissionCatalog = {
  engine: 'hermes',
  displayName: 'Hermes',
  tierMode: { read: 'ask', write: 'workspace_session', full: 'session' },
  fullMode: 'native',
  modes: [
    { id: 'ask', label: 'Ask', description: 'Ask before edits and commands', tier: 'read' },
    { id: 'workspace_session', label: 'Accept Edits', description: 'Approve workspace edits for the session', tier: 'write' },
    { id: 'session', label: 'Full Access', description: 'Approve all actions for the session', tier: 'full' },
  ],
}

const DEVIN_CATALOG: EnginePermissionCatalog = {
  engine: 'devin',
  displayName: 'Devin CLI',
  tierMode: { read: 'ask', write: 'accept-edits', full: 'bypass' },
  fullMode: 'native',
  modes: [
    { id: 'ask', label: 'Ask', description: 'Ask before edits and commands', tier: 'read' },
    { id: 'accept-edits', label: 'Accept Edits', description: 'Auto-approve file edits', tier: 'write' },
    { id: 'smart', label: 'Smart', description: 'Automatic safety approval', tier: 'write' },
    { id: 'bypass', label: 'Full Access', description: 'No approval prompts', tier: 'full' },
  ],
}

const DROID_CATALOG: EnginePermissionCatalog = {
  engine: 'droid',
  displayName: 'Factory Droid',
  tierMode: { read: 'normal', write: 'auto-medium', full: 'auto-high' },
  fullMode: 'native',
  modes: [
    { id: 'normal', label: 'Default', description: 'Ask before edits and commands', tier: 'read' },
    { id: 'auto-medium', label: 'Auto', description: 'Approve workspace actions', tier: 'write' },
    { id: 'auto-high', label: 'Full Access', description: 'No approval prompts', tier: 'full' },
  ],
}

/** Fallback for ACP dialects without a published mapping: the platform still auto-approves in full mode. */
const ACP_FALLBACK_CATALOG: EnginePermissionCatalog = {
  engine: 'acp',
  displayName: 'ACP agent',
  tierMode: { read: 'plan', write: 'accept-edits', full: 'auto' },
  fullMode: 'client-auto-approve',
  note: 'The native mode ids come from the ACP client’s own mode list; unsupported ids fall back to the session tier default.',
  modes: [
    { id: 'default', label: 'Default', description: 'Ask before edits and commands', tier: 'write' },
    { id: 'accept-edits', label: 'Accept Edits', description: 'Approve edits only', tier: 'write' },
    { id: 'auto', label: 'Auto', description: 'Approve safe actions' },
    { id: 'plan', label: 'Plan', description: 'Read-only planning', tier: 'read' },
  ],
}

export const ENGINE_PERMISSION_CATALOGS: readonly EnginePermissionCatalog[] = [
  CLAUDE_CATALOG,
  CODEX_CATALOG,
  DSH_CATALOG,
  ANTIGRAVITY_CATALOG,
  CURSOR_CATALOG,
  GEMINI_CATALOG,
  CODEBUDDY_CATALOG,
  KIMI_CATALOG,
  QWEN_CODE_CATALOG,
  GOOSE_CATALOG,
  HERMES_CATALOG,
  DEVIN_CATALOG,
  DROID_CATALOG,
]

const BY_ENGINE: ReadonlyMap<string, EnginePermissionCatalog> = new Map(
  ENGINE_PERMISSION_CATALOGS.map((c) => [c.engine, c]),
)

/** Normalize runtime/engine identifiers (e.g. `acp:cursor` -> `cursor`, `claude-code` -> `claude`). */
export function normalizePermissionEngine(engine: string | undefined): string | undefined {
  if (!engine) return undefined
  const raw = engine.trim().toLowerCase()
  if (!raw) return undefined
  if (raw.startsWith('acp:')) return raw.slice(4) || 'acp'
  if (raw === 'claude-code') return 'claude'
  return raw
}

/** Catalog for an engine id; unknown `acp` / `acp:<dialect>` dialects get the generic ACP fallback. */
export function permissionCatalogFor(engine: string | undefined): EnginePermissionCatalog | undefined {
  if (!engine) return undefined
  const raw = engine.trim().toLowerCase()
  if (!raw) return undefined
  const isAcpPrefixed = raw.startsWith('acp:')
  const key = normalizePermissionEngine(raw)
  if (!key) return undefined
  return BY_ENGINE.get(key) ?? (key === 'acp' || isAcpPrefixed ? ACP_FALLBACK_CATALOG : undefined)
}

/** The exact native mode a session gets for a tier (undefined = engine has no such mapping). */
export function nativeModeForTier(engine: string | undefined, tier: SessionPermissionTier): string | undefined {
  return permissionCatalogFor(engine)?.tierMode[tier]
}

/** Coarse tier for a native mode id. Exact tier defaults win; ambiguous modes (e.g. Antigravity `auto`) return undefined. */
export function tierForNativeMode(engine: string | undefined, modeId: string | undefined): SessionPermissionTier | undefined {
  const cat = permissionCatalogFor(engine)
  if (!cat || !modeId) return undefined
  for (const tier of SESSION_PERMISSION_TIERS) if (cat.tierMode[tier] === modeId) return tier
  const direct = cat.modes.find((m) => m.id === modeId)?.tier
  if (direct) return direct
  // Claude Code supports `auto` and `dontAsk` native modes (write-capable, not listed in the minimal UI picker).
  if (cat.engine === 'claude' && (modeId === 'auto' || modeId === 'dontAsk')) return 'write'
  // CodeBuddy >= 2.121.0 renamed `bypassPermissions` to `fullAccess`.
  if (cat.engine === 'codebuddy' && modeId === 'fullAccess') return 'full'
  return undefined
}

/**
 * Resolve a coarse platform permission tier (`read` | `write` | `full`) for any native engine mode id,
 * falling back to universal mode semantics (`plan`/`read-only` -> `read`, full-access ids -> `full`,
 * interactive/edit/auto modes -> `write`) when the engine catalog does not list the mode explicitly.
 */
export function resolveTierForNativeMode(engine: string | undefined, modeId: string | undefined): SessionPermissionTier | undefined {
  const direct = tierForNativeMode(engine, modeId)
  if (direct) return direct
  const id = modeId?.trim()
  if (!id) return undefined
  if (id === 'plan' || id === 'read-only' || id === 'readonly' || id === 'ask') return 'read'
  if (FULL_ACCESS_MODE_IDS.includes(id)) return 'full'
  if (
    id === 'default' || id === 'normal' || id === 'approve'
    || id === 'acceptEdits' || id === 'accept-edits' || id === 'autoEdit' || id === 'auto_edit' || id === 'auto-edit'
    || id === 'workspace-write' || id === 'workspace_session'
    || id === 'auto' || id === 'smart' || id === 'smart_approve' || id === 'auto-medium'
    || id === 'dontAsk' || id === 'agent' || id === 'code'
  ) {
    return 'write'
  }
  return undefined
}

/** True when the engine's native mode list contains this id (no permissive guessing). */
export function isNativePermissionMode(engine: string | undefined, modeId: string): boolean {
  const cat = permissionCatalogFor(engine)
  return cat?.modes.some((m) => m.id === modeId) ?? false
}

/** How `full` behaves for an engine — callers use this to warn instead of silently leaving the user stuck. */
export function fullModeMechanism(engine: string | undefined): FullModeMechanism {
  return permissionCatalogFor(engine)?.fullMode ?? 'client-auto-approve'
}

/** Known native full-access mode ids across supported engines (ordered by specificity). */
export const FULL_ACCESS_MODE_IDS: readonly string[] = [
  'turbo',
  'bypassPermissions',
  'danger-full-access',
  'yolo',
  'fullAccess',
  'full_access',
  'bypass',
  'auto-high',
  'session',
]

/** Pick the preferred full-access native mode id from an advertised mode list (and optional engine catalog). */
export function preferredFullModeId(
  modes: readonly { id: string }[] | undefined,
  engine?: string | undefined,
): string | undefined {
  const normEngine = normalizePermissionEngine(engine)
  const fromCatalog = nativeModeForTier(engine, 'full')
  if (modes && modes.length > 0) {
    if (fromCatalog && modes.some((m) => m.id === fromCatalog)) return fromCatalog
    for (const id of FULL_ACCESS_MODE_IDS) {
      if (modes.some((m) => m.id === id)) return id
    }
    if (normEngine === 'kimi' && modes.some((m) => m.id === 'auto')) return 'auto'
    if (normEngine === 'goose' && modes.some((m) => m.id === 'auto')) return 'auto'
  }
  return fromCatalog
}

/** One-line explanation of a tier on a specific engine, e.g. `full → turbo (client auto-approve)`. */
export function describeTierMode(engine: string | undefined, tier: SessionPermissionTier): { tier: SessionPermissionTier; nativeMode: string | undefined; fullMode: FullModeMechanism } {
  return { tier, nativeMode: nativeModeForTier(engine, tier), fullMode: fullModeMechanism(engine) }
}
