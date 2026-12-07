/**
 * Unified local & remote agent discovery and adapter factory registry
 * (Claude SDK/stream-json, Codex Shared Pool, built-in ACP Dialects, and user-defined custom ACP agents).
 */
import { homedir } from 'node:os'
import { findExecutable, probeVersion, refreshSearchDirs } from './env.ts'
import {
  ACP_LAUNCH_SPECS,
  commandsForAcpSpec,
  extraSearchDirsForAcp,
  getAcpAgentSpec,
  isBundledDshRuntimePath,
  probeAcpAuthStatus,
  specFromCustomAcp,
  type AcpAgentSpec,
  type AcpInteropInfo,
  type CustomAcpAgentConfig,
} from './acp-dialects.ts'
import { createDialectAcpAdapter } from './acp.ts'
import { createClaudeAdapter } from './claude.ts'
import { createCodexAdapter } from './codex.ts'
import type { ProviderOwnershipJournal } from '../runtime/ownership-journal.ts'
import type { AgentAdapter, PermissionTier, RemoteSpawnTransport } from './types.ts'

export interface ScannedAcpAgent {
  id: string
  name: string
  command: string
  args?: string[]
  installed: boolean
  path?: string
  version?: string
  signedIn?: 'yes' | 'no' | 'unknown'
  transport: 'acp'
  custom?: boolean
  loginHint?: string
  installHint?: string
  interop?: AcpInteropInfo
}

export const BUILTIN_STRUCTURED_AGENT_IDS = ['claude', 'codex', 'dsh'] as const
export const BUILTIN_ACP_AGENT_IDS: readonly string[] = ACP_LAUNCH_SPECS.map((s) => s.id)
export const ALL_KNOWN_AGENT_IDS: readonly string[] = [...BUILTIN_STRUCTURED_AGENT_IDS, ...BUILTIN_ACP_AGENT_IDS]

export function isKnownAgentId(id: string, customSpecs?: readonly CustomAcpAgentConfig[]): boolean {
  return id === 'claude' || id === 'codex' || id === 'dsh' || getAcpAgentSpec(id, customSpecs) !== undefined
}

/** Resolve the first installed executable path across a spec's primary command and any aliases. */
export function resolveAcpExecutable(
  spec: AcpAgentSpec,
  opts: { homeDir?: string; searchPath?: string; includeShellPath?: boolean } = {},
): { command: string; path: string } | undefined {
  const home = opts.homeDir ?? homedir()
  const searchPath = opts.searchPath ?? (process.env['PATH'] ?? process.env['Path'] ?? '')
  const extraDirs = extraSearchDirsForAcp(spec, home, { includeShellPath: opts.includeShellPath ?? true })
  const exclude = spec.id === 'dsh-acp' ? isBundledDshRuntimePath : undefined
  for (const cmd of commandsForAcpSpec(spec)) {
    const bin = findExecutable(cmd, searchPath, extraDirs, exclude)
    if (bin !== undefined) {
      return { command: cmd, path: bin }
    }
  }
  return undefined
}

async function probeAcpInstall(bin: string, custom?: boolean): Promise<{ installed: boolean; version?: string }> {
  const probed = await probeVersion(bin).catch(() => ({ ok: false, version: undefined as string | undefined, spawnErrorCode: 'UNKNOWN', exitCode: null as number | null, timedOut: false }))
  if (probed.ok) {
    return { installed: true, ...(probed.version ? { version: probed.version } : {}) }
  }
  // Fatal launch failure (broken symlink, non-executable, missing interpreter, timeout) means unusable.
  const fatalLaunch = Boolean(probed.spawnErrorCode) || probed.exitCode === 126 || probed.exitCode === 127 || Boolean(probed.timedOut)
  if (fatalLaunch) {
    return { installed: false }
  }
  // Some CLIs don't accept `--version` (only `-V` or `--help`). Probe lightweight fallbacks before giving up.
  const altV = await probeVersion(bin, ['-V']).catch(() => ({ ok: false, version: undefined as string | undefined }))
  if (altV.ok) {
    return { installed: true, ...(altV.version ? { version: altV.version } : {}) }
  }
  const altHelp = await probeVersion(bin, ['--help']).catch(() => ({ ok: false }))
  if (altHelp.ok) {
    return { installed: true }
  }
  // Custom ACP wrappers sometimes only speak stdio ACP without version/help flags, yet spawned cleanly.
  return { installed: Boolean(custom) }
}

/** Concurrently probe all built-in ACP coding agents plus any user-defined custom ACP agents. */
export async function scanInstalledAcpAgents(opts: {
  homeDir?: string
  includeMissing?: boolean
  customSpecs?: readonly CustomAcpAgentConfig[]
  skipShellRefresh?: boolean
  includeShellPath?: boolean
  searchPath?: string
} = {}): Promise<ScannedAcpAgent[]> {
  const includeShellPath = opts.includeShellPath ?? true
  if (!opts.skipShellRefresh && includeShellPath) {
    await refreshSearchDirs().catch(() => undefined)
  }
  const home = opts.homeDir ?? homedir()
  const allSpecs = [
    ...ACP_LAUNCH_SPECS,
    ...(opts.customSpecs ?? []).flatMap((c) => {
      try { return [specFromCustomAcp(c)] } catch { return [] }
    }),
  ]
  const results = await Promise.all(
    allSpecs.map(async (spec): Promise<ScannedAcpAgent> => {
      const resolved = resolveAcpExecutable(spec, {
        homeDir: home,
        ...(opts.searchPath !== undefined ? { searchPath: opts.searchPath } : {}),
        includeShellPath,
      })
      const base: ScannedAcpAgent = {
        id: spec.id,
        name: spec.name,
        command: resolved?.command ?? spec.command,
        args: spec.args({}),
        installed: false,
        transport: 'acp',
        ...(spec.custom ? { custom: true } : {}),
        ...(spec.loginHint ? { loginHint: spec.loginHint } : {}),
        ...(spec.installHint ? { installHint: spec.installHint } : {}),
        ...(spec.interop ? { interop: spec.interop } : {}),
      }
      if (!resolved) return base
      const probed = await probeAcpInstall(resolved.path, spec.custom)
      const signedIn = probed.installed
        ? await probeAcpAuthStatus(spec, resolved.path, { ...(spec.env ? { env: spec.env } : {}) })
        : 'unknown'
      return {
        ...base,
        installed: probed.installed,
        path: resolved.path,
        ...(probed.version ? { version: probed.version.slice(0, 200) } : {}),
        ...(probed.installed && signedIn !== 'unknown' ? { signedIn } : {}),
      }
    }),
  )
  return opts.includeMissing ? results : results.filter((r) => r.installed)
}

/** Instantiate the appropriate adapter for any known agent id (`claude`, `codex`, built-in ACP, or custom ACP). */
export function createRegisteredAdapter(
  id: string,
  opts: {
    command?: string
    env?: Record<string, string>
    mode?: PermissionTier
    ownership?: ProviderOwnershipJournal
    customSpecs?: readonly CustomAcpAgentConfig[]
    remote?: RemoteSpawnTransport
    defaultCwd?: string
  } = {},
): AgentAdapter {
  if (id === 'claude') {
    return createClaudeAdapter(
      { command: opts.command ?? 'claude', ...(opts.env ? { env: opts.env } : {}) },
      {
        ...(opts.ownership ? { ownership: opts.ownership } : {}),
        ...(opts.remote ? { remote: opts.remote, transport: 'stream-json' } : {}),
      },
    )
  }
  if (id === 'codex') {
    return createCodexAdapter(
      { command: opts.command ?? 'codex', ...(opts.env ? { env: opts.env } : {}) },
      {
        ...(opts.ownership ? { ownership: opts.ownership } : {}),
        ...(opts.remote ? { remote: opts.remote } : {}),
      },
    )
  }
  if (id === 'dsh') {
    throw new Error("Agent id 'dsh' is reserved for the built-in DSH Super Agent host; use 'dsh-acp' for a locally installed DeepSeek Harness CLI")
  }
  if (getAcpAgentSpec(id, opts.customSpecs)) {
    return createDialectAcpAdapter(id, opts)
  }
  throw new Error(`Unsupported agent id: ${id}`)
}
