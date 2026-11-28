/**
 * Unified local & remote agent discovery and adapter factory registry
 * (Claude SDK/stream-json, Codex Shared Pool, 22 built-in ACP Dialects, and user-defined custom ACP agents).
 */
import { homedir } from 'node:os'
import { findExecutable, probeVersion } from './env.ts'
import {
  ACP_LAUNCH_SPECS,
  extraSearchDirsForAcp,
  getAcpAgentSpec,
  specFromCustomAcp,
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

/** Concurrently probe all 22 built-in ACP coding agents plus any user-defined custom ACP agents. */
export async function scanInstalledAcpAgents(opts: {
  homeDir?: string
  includeMissing?: boolean
  customSpecs?: readonly CustomAcpAgentConfig[]
} = {}): Promise<ScannedAcpAgent[]> {
  const home = opts.homeDir ?? homedir()
  const allSpecs = [
    ...ACP_LAUNCH_SPECS,
    ...(opts.customSpecs ?? []).flatMap((c) => {
      try { return [specFromCustomAcp(c)] } catch { return [] }
    }),
  ]
  const results = await Promise.all(
    allSpecs.map(async (spec): Promise<ScannedAcpAgent> => {
      const bin = findExecutable(spec.command, process.env['PATH'] ?? '', extraSearchDirsForAcp(spec, home))
      const base: ScannedAcpAgent = {
        id: spec.id,
        name: spec.name,
        command: spec.command,
        args: spec.args({}),
        installed: false,
        transport: 'acp',
        ...(spec.custom ? { custom: true } : {}),
        ...(spec.loginHint ? { loginHint: spec.loginHint } : {}),
        ...(spec.installHint ? { installHint: spec.installHint } : {}),
        ...(spec.interop ? { interop: spec.interop } : {}),
      }
      if (!bin) return base
      const probed = await probeVersion(bin).catch(() => ({ ok: false, version: undefined }))
      // Some custom/ACP binaries don't support `--version` (non-zero exit), yet exist and are executable.
      const installed = spec.custom ? true : probed.ok
      return {
        ...base,
        installed,
        path: bin,
        ...(probed.version ? { version: probed.version.slice(0, 200) } : {}),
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
  if (getAcpAgentSpec(id, opts.customSpecs)) {
    return createDialectAcpAdapter(id, opts)
  }
  throw new Error(`Unsupported agent id: ${id}`)
}
