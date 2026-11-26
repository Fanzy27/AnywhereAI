/**
 * Unified local agent discovery & adapter factory registry (Claude SDK, Codex Shared Pool, and 17+ ACP Dialects).
 * Allows desktop setup and standalone device nodes to detect and launch any installed coding agent with zero glue code.
 */
import { homedir } from 'node:os'
import { findExecutable, probeVersion } from './env.ts'
import { ACP_LAUNCH_SPECS, extraSearchDirsForAcp, getAcpAgentSpec } from './acp-dialects.ts'
import { createDialectAcpAdapter } from './acp.ts'
import { createClaudeAdapter } from './claude.ts'
import { createCodexAdapter } from './codex.ts'
import type { ProviderOwnershipJournal } from '../runtime/ownership-journal.ts'
import type { AgentAdapter } from './types.ts'

export interface ScannedAcpAgent {
  id: string
  name: string
  command: string
  installed: boolean
  path?: string
  version?: string
  transport: 'acp'
}

export const BUILTIN_STRUCTURED_AGENT_IDS = ['claude', 'codex', 'dsh'] as const
export const BUILTIN_ACP_AGENT_IDS: readonly string[] = ACP_LAUNCH_SPECS.map((s) => s.id)
export const ALL_KNOWN_AGENT_IDS: readonly string[] = [...BUILTIN_STRUCTURED_AGENT_IDS, ...BUILTIN_ACP_AGENT_IDS]

export function isKnownAgentId(id: string): boolean {
  return id === 'claude' || id === 'codex' || id === 'dsh' || getAcpAgentSpec(id) !== undefined
}

/** Concurrently probe all 17 built-in ACP coding agents on this machine (returns only installed ones unless `includeMissing`). */
export async function scanInstalledAcpAgents(opts: { homeDir?: string; includeMissing?: boolean } = {}): Promise<ScannedAcpAgent[]> {
  const home = opts.homeDir ?? homedir()
  const results = await Promise.all(
    ACP_LAUNCH_SPECS.map(async (spec): Promise<ScannedAcpAgent> => {
      const bin = findExecutable(spec.command, process.env['PATH'] ?? '', extraSearchDirsForAcp(spec, home))
      if (!bin) {
        return { id: spec.id, name: spec.name, command: spec.command, installed: false, transport: 'acp' }
      }
      const probed = await probeVersion(bin).catch(() => ({ ok: false, version: undefined }))
      return {
        id: spec.id,
        name: spec.name,
        command: spec.command,
        installed: probed.ok,
        path: bin,
        ...(probed.version ? { version: probed.version.slice(0, 200) } : {}),
        transport: 'acp',
      }
    }),
  )
  return opts.includeMissing ? results : results.filter((r) => r.installed)
}

/** Instantiate the appropriate adapter for any known agent id (`claude`, `codex`, or any ACP dialect). */
export function createRegisteredAdapter(
  id: string,
  opts: { command?: string; env?: Record<string, string>; ownership?: ProviderOwnershipJournal } = {},
): AgentAdapter {
  if (id === 'claude') {
    return createClaudeAdapter(
      { command: opts.command ?? 'claude', ...(opts.env ? { env: opts.env } : {}) },
      { ...(opts.ownership ? { ownership: opts.ownership } : {}) },
    )
  }
  if (id === 'codex') {
    return createCodexAdapter(
      { command: opts.command ?? 'codex', ...(opts.env ? { env: opts.env } : {}) },
      { ...(opts.ownership ? { ownership: opts.ownership } : {}) },
    )
  }
  if (getAcpAgentSpec(id)) {
    return createDialectAcpAdapter(id, opts)
  }
  throw new Error(`Unsupported agent id: ${id}`)
}
