/**
 * Unified local & remote agent discovery and adapter factory registry
 * (Claude SDK/stream-json, Codex Shared Pool, built-in ACP Dialects, and user-defined custom ACP agents).
 */
import { homedir } from 'node:os'
import type { CliCompatStatus, CliProbeStatus } from '@anywhereai/protocol'
import { cleanEnv, findExecutable, probeVersion, refreshSearchDirs } from './env.ts'
import { buildVersionProbeArgs } from './cli-specs.ts'
import {
  evaluateCliVersionCompat,
  findExecutablePastNamesakes,
  isAntigravityIdeLauncher,
  isVsCodeCopilotShim,
  parseAgentCliVersion,
  probeCliVersion,
  sanitizeEngineVersion,
} from './cli-version.ts'
import {
  ACP_LAUNCH_SPECS,
  commandsForAcpSpec,
  extraSearchDirsForAcp,
  getAcpAgentSpec,
  isBundledDshRuntimePath,
  probeAcpAuthStatus,
  resolveAllAcpSpecs,
  type AcpAgentSpec,
  type AcpInteropInfo,
  type CustomAcpAgentConfig,
} from './acp-dialects.ts'
import {
  loadAgentProfilesFile,
  mergeAgentCapabilities,
  resolveStructuredProfile,
  resolveVersionedAcpSpec,
  type AgentProfileConfig,
  type ResolvedStructuredProfile,
} from './agent-profiles.ts'
import { createDialectAcpAdapter } from './acp.ts'
import { createClaudeAdapter } from './claude.ts'
import { createCodexAdapter } from './codex.ts'
import type { ProviderOwnershipJournal } from '../runtime/ownership-journal.ts'
import type { AgentAdapter, AgentAdapterMetadata, PermissionTier, RemoteSpawnTransport } from './types.ts'

export interface ScannedAcpAgent {
  id: string
  name: string
  command: string
  args?: string[]
  installed: boolean
  path?: string
  version?: string
  compatStatus?: CliCompatStatus
  minimumVersion?: string
  compatWarning?: string
  upgradeHint?: string
  probeStatus?: CliProbeStatus
  signedIn?: 'yes' | 'no' | 'unknown'
  transport: 'acp'
  custom?: boolean
  extends?: string
  loginHint?: string
  loginCommand?: string
  resumeCommand?: string
  installHint?: string
  interop?: AcpInteropInfo
}

export const BUILTIN_STRUCTURED_AGENT_IDS = ['claude', 'codex', 'dsh'] as const
export const BUILTIN_ACP_AGENT_IDS: readonly string[] = ACP_LAUNCH_SPECS.map((s) => s.id)
export const ALL_KNOWN_AGENT_IDS: readonly string[] = [...BUILTIN_STRUCTURED_AGENT_IDS, ...BUILTIN_ACP_AGENT_IDS]
export const KNOWN_PROFILE_BASE_IDS: ReadonlySet<string> = new Set(['claude', 'codex', ...BUILTIN_ACP_AGENT_IDS])

export function isKnownAgentId(
  id: string,
  customSpecs?: readonly CustomAcpAgentConfig[],
  profiles?: readonly AgentProfileConfig[],
): boolean {
  return id === 'claude'
    || id === 'codex'
    || id === 'dsh'
    || resolveStructuredProfile(id, profiles) !== undefined
    || getAcpAgentSpec(id, customSpecs, profiles) !== undefined
}

function excludeCandidateForAcpSpec(spec: AcpAgentSpec): ((candidate: string) => boolean) | undefined {
  switch (spec.namesakePolicy) {
    case 'skip_refused_version': return isBundledDshRuntimePath
    case 'exclude_antigravity_ide': return isAntigravityIdeLauncher
    case 'exclude_vscode_copilot': return isVsCodeCopilotShim
    default: return undefined
  }
}

function skipRefusedVersionForSpec(spec: AcpAgentSpec): boolean {
  return spec.namesakePolicy === 'skip_refused_version' || spec.refusedVersionIsAnotherProgram === true
}

/** Resolve the first installed executable path across a spec's primary command and any aliases. */
export function resolveAcpExecutable(
  spec: AcpAgentSpec,
  opts: { homeDir?: string; searchPath?: string; includeShellPath?: boolean; extraSearchDirs?: readonly string[]; env?: Record<string, string> } = {},
): { command: string; path: string } | undefined {
  const home = opts.homeDir ?? homedir()
  const searchPath = opts.searchPath ?? (process.env['PATH'] ?? process.env['Path'] ?? '')
  const extraDirs = [
    ...(opts.extraSearchDirs ?? []),
    ...extraSearchDirsForAcp(spec, home, {
      includeShellPath: opts.includeShellPath ?? true,
      ...(opts.env ? { env: { ...process.env, ...opts.env } } : {}),
    }),
  ]
  const exclude = excludeCandidateForAcpSpec(spec)
  for (const cmd of commandsForAcpSpec(spec)) {
    const bin = findExecutable(cmd, searchPath, extraDirs, exclude)
    if (bin !== undefined) {
      return { command: cmd, path: bin }
    }
  }
  return undefined
}

async function resolveAcpExecutableAsync(
  spec: AcpAgentSpec,
  opts: {
    homeDir?: string
    searchPath?: string
    includeShellPath?: boolean
    extraSearchDirs?: readonly string[]
    env?: Record<string, string>
  } = {},
): Promise<{ command: string; path: string } | undefined> {
  const home = opts.homeDir ?? homedir()
  const searchPath = opts.searchPath ?? (process.env['PATH'] ?? process.env['Path'] ?? '')
  const extraDirs = [
    ...(opts.extraSearchDirs ?? []),
    ...extraSearchDirsForAcp(spec, home, {
      includeShellPath: opts.includeShellPath ?? true,
      ...(opts.env ? { env: { ...process.env, ...opts.env } } : {}),
    }),
  ]
  return findExecutablePastNamesakes({
    commands: commandsForAcpSpec(spec),
    homeDir: home,
    searchPath,
    extraDirs,
    includeShellPath: opts.includeShellPath ?? true,
    exclude: excludeCandidateForAcpSpec(spec),
    skipRefusedVersion: skipRefusedVersionForSpec(spec),
    ...(spec.versionArgs ? { versionArgs: spec.versionArgs } : {}),
    ...(opts.env ? { env: opts.env } : {}),
    ...(spec.stripEnv && spec.stripEnv.length > 0 ? { stripEnv: spec.stripEnv } : {}),
  })
}

function stripEnvKeys(env: Record<string, string>, stripKeys?: readonly string[]): Record<string, string> {
  if (!stripKeys || stripKeys.length === 0) return env
  const out = { ...env }
  if (process.platform === 'win32') {
    const lowerSet = new Set(stripKeys.map((k) => k.toLowerCase()))
    for (const k of Object.keys(out)) {
      if (lowerSet.has(k.toLowerCase())) delete out[k]
    }
  } else {
    for (const k of stripKeys) delete out[k]
  }
  return out
}

const EXPLICIT_VERSION_TOKEN_RE = /^(?:--version|-v|-V|version)$/

function buildAltShortVersionArgs(versionArgs: readonly string[] | undefined): string[] {
  if (!versionArgs || versionArgs.length === 0) return ['-V']
  const prefix = versionArgs.filter((a) => !EXPLICIT_VERSION_TOKEN_RE.test(a))
  return [...prefix, '-V']
}

async function probeAcpInstall(
  spec: AcpAgentSpec,
  bin: string,
  env?: Record<string, string>,
): Promise<{ installed: boolean; version?: string; parsedVersion?: string; probeStatus: CliProbeStatus }> {
  const agentId = spec.extendsId ?? spec.id
  const overrideEnv = stripEnvKeys({ ...(env ?? {}), ...(spec.env ?? {}) }, spec.stripEnv)
  const fullProbeEnv = stripEnvKeys(cleanEnv(process.env, overrideEnv), spec.stripEnv)

  const probed = await probeCliVersion({
    agentId,
    executable: bin,
    ...(spec.versionArgs ? { versionArgs: spec.versionArgs } : {}),
    ...(spec.parseVersion ? { customParser: spec.parseVersion } : {}),
    ...(Object.keys(overrideEnv).length > 0 ? { env: overrideEnv } : {}),
    ...(spec.stripEnv && spec.stripEnv.length > 0 ? { stripEnv: spec.stripEnv } : {}),
    ...(spec.scrubWindowsShell ? { scrubWindowsShell: true } : {}),
  }).catch(() => ({
    ok: false,
    status: 'missing' as const,
    rawVersion: undefined as string | undefined,
    parsedVersion: undefined as string | undefined,
  }))
  const primaryOk = probed.ok
  const primaryStatus: CliProbeStatus = probed.status
  const primaryParsed = probed.parsedVersion
  const primaryRaw = probed.rawVersion

  if (primaryOk) {
    const version = primaryParsed ?? primaryRaw
    return {
      installed: true,
      ...(version ? { version } : {}),
      ...(primaryParsed ? { parsedVersion: primaryParsed } : {}),
      probeStatus: 'ok',
    }
  }
  // Fatal launch failure (missing binary, broken interpreter, timeout, output overflow, cwd permission) means unusable.
  if (primaryStatus !== 'refused') {
    return { installed: false, probeStatus: primaryStatus }
  }
  // Some CLIs don't accept `--version` (only `-V` or `--help`). Probe lightweight fallbacks before giving up.
  const primaryArgs = buildVersionProbeArgs(spec.versionArgs)
  const altVArgs = buildAltShortVersionArgs(spec.versionArgs)
  if (altVArgs.join('\0') !== primaryArgs.join('\0')) {
    const altV = await probeVersion(bin, altVArgs, fullProbeEnv, 6_000, {
      maxOutputBytes: 16_384,
      killOnOutputLimit: false,
      noAutoInstall: true,
    }).catch(() => ({ ok: false, version: undefined as string | undefined, rawOutput: undefined as string | undefined }))
    if (altV.ok) {
      const text = altV.rawOutput ?? altV.version ?? ''
      const parsedVersion = parseAgentCliVersion(agentId, text, {
        command: bin,
        ...(spec.parseVersion ? { customParser: spec.parseVersion } : {}),
      })
      const rawVersion = sanitizeEngineVersion(altV.version ?? parsedVersion)
      const version = parsedVersion ?? rawVersion
      return {
        installed: true,
        ...(version ? { version } : {}),
        ...(parsedVersion ? { parsedVersion } : {}),
        probeStatus: 'ok',
      }
    }
  }
  if (!skipRefusedVersionForSpec(spec)) {
    const altHelp = await probeVersion(bin, ['--help'], fullProbeEnv, 6_000, {
      maxOutputBytes: 16_384,
      killOnOutputLimit: false,
      noAutoInstall: true,
    }).catch(() => ({ ok: false }))
    if (altHelp.ok) {
      return { installed: true, probeStatus: 'ok' }
    }
  }
  // Custom ACP wrappers sometimes only speak stdio ACP without version/help flags, yet spawned cleanly.
  return { installed: Boolean(spec.custom), probeStatus: 'refused' }
}

/** Concurrently probe all built-in ACP coding agents, profile overrides/extensions, and user-defined custom ACP agents. */
export async function scanInstalledAcpAgents(opts: {
  homeDir?: string
  includeMissing?: boolean
  customSpecs?: readonly CustomAcpAgentConfig[]
  profiles?: readonly AgentProfileConfig[]
  skipShellRefresh?: boolean
  includeShellPath?: boolean
  searchPath?: string
  extraSearchDirs?: readonly string[]
  env?: Record<string, string>
} = {}): Promise<ScannedAcpAgent[]> {
  const includeShellPath = opts.includeShellPath ?? true
  if (!opts.skipShellRefresh && includeShellPath) {
    await refreshSearchDirs().catch(() => undefined)
  }
  const home = opts.homeDir ?? homedir()
  const allSpecs = resolveAllAcpSpecs(opts.customSpecs, opts.profiles)
  const results = await Promise.all(
    allSpecs.map(async (spec): Promise<ScannedAcpAgent> => {
      const baseProbeEnv = stripEnvKeys(
        {
          HOME: home,
          ...(opts.env ?? {}),
          ...(spec.env ?? {}),
        },
        spec.stripEnv,
      )
      const resolved = await resolveAcpExecutableAsync(spec, {
        homeDir: home,
        ...(opts.searchPath !== undefined ? { searchPath: opts.searchPath } : {}),
        ...(opts.extraSearchDirs !== undefined ? { extraSearchDirs: opts.extraSearchDirs } : {}),
        includeShellPath,
        env: baseProbeEnv,
      })
      const base: ScannedAcpAgent = {
        id: spec.id,
        name: spec.name,
        command: resolved?.command ?? spec.command,
        args: spec.args({}),
        installed: false,
        probeStatus: 'missing',
        transport: 'acp',
        ...(spec.custom ? { custom: true } : {}),
        ...(spec.extendsId ? { extends: spec.extendsId } : {}),
        ...(spec.loginHint ? { loginHint: spec.loginHint } : {}),
        ...(spec.loginCommand ? { loginCommand: spec.loginCommand } : {}),
        ...(spec.resumeCommand ? { resumeCommand: spec.resumeCommand } : {}),
        ...(spec.installHint ? { installHint: spec.installHint } : {}),
        ...(spec.interop ? { interop: spec.interop } : {}),
      }
      if (!resolved) return base
      const probed = await probeAcpInstall(spec, resolved.path, baseProbeEnv)
      const versionForRules = probed.parsedVersion ?? probed.version
      const effectiveSpec = probed.installed && versionForRules
        ? resolveVersionedAcpSpec(spec, versionForRules)
        : spec
      const compat = probed.installed
        ? evaluateCliVersionCompat(versionForRules, {
            agentId: effectiveSpec.extendsId ?? effectiveSpec.id,
            agentName: effectiveSpec.name,
            command: resolved.path,
            ...(effectiveSpec.parseVersion ? { customParser: effectiveSpec.parseVersion } : {}),
            minimumVersions: effectiveSpec.minimumVersions,
            outdatedBelow: effectiveSpec.outdatedBelow,
            ignoreMinimumVersion: effectiveSpec.ignoreMinimumVersion,
            installHint: effectiveSpec.installHint,
          })
        : undefined
      const probeEnv = stripEnvKeys(
        {
          HOME: home,
          ...(opts.env ?? {}),
          ...(effectiveSpec.env ?? {}),
        },
        effectiveSpec.stripEnv,
      )
      const signedIn = probed.installed
        ? await probeAcpAuthStatus(effectiveSpec, resolved.path, { env: probeEnv })
        : 'unknown'
      const effectiveUpgradeHint = probed.installed ? compat?.upgradeHint : undefined
      return {
        ...base,
        args: effectiveSpec.args({}),
        ...(effectiveSpec.loginHint ? { loginHint: effectiveSpec.loginHint } : {}),
        ...(effectiveSpec.loginCommand ? { loginCommand: effectiveSpec.loginCommand } : {}),
        ...(effectiveSpec.resumeCommand ? { resumeCommand: effectiveSpec.resumeCommand } : {}),
        ...(effectiveSpec.installHint ? { installHint: effectiveSpec.installHint } : {}),
        installed: probed.installed,
        path: resolved.path,
        probeStatus: probed.probeStatus,
        ...(probed.version ? { version: probed.version.slice(0, 200) } : {}),
        ...(compat ? { compatStatus: compat.status } : {}),
        ...(compat?.minimumVersion ? { minimumVersion: compat.minimumVersion } : {}),
        ...(compat?.warning ? { compatWarning: compat.warning } : {}),
        ...(effectiveUpgradeHint ? { upgradeHint: effectiveUpgradeHint } : {}),
        ...(probed.installed && signedIn !== 'unknown' ? { signedIn } : {}),
      }
    }),
  )
  return opts.includeMissing ? results : results.filter((r) => r.installed)
}

export function wrapStructuredAdapterWithProfile(
  inner: AgentAdapter,
  initial: ResolvedStructuredProfile,
  initialProfiles: readonly AgentProfileConfig[],
  reloadProfiles?: () => readonly AgentProfileConfig[],
): AgentAdapter {
  let profiles = initialProfiles
  let current = initial
  const listeners = new Set<() => void>()
  const fingerprint = (r: ResolvedStructuredProfile): string =>
    JSON.stringify([r.capabilityOverrides ?? null, r.loginHint ?? null, r.loginCommand ?? null, r.resumeCommand ?? null, r.defaultModes ?? null])

  const emitChanged = (): void => {
    for (const cb of [...listeners]) {
      try { cb() } catch { /* ignore */ }
    }
  }

  const syncCurrentFromVersion = (version?: string): boolean => {
    const effectiveVersion = version ?? inner.version?.()
    const next = resolveStructuredProfile(initial.id, profiles, effectiveVersion)
    if (next && fingerprint(next) !== fingerprint(current)) {
      current = next
      return true
    }
    return false
  }

  // Subscribe once to inner runtime capability/version updates so `current` is ALWAYS refreshed
  // BEFORE any downstream listener reads `capabilities()` or `metadata()`.
  let innerUnsub: (() => void) | undefined
  if (typeof inner.onCapabilitiesChanged === 'function') {
    innerUnsub = inner.onCapabilitiesChanged(() => {
      syncCurrentFromVersion()
      emitChanged()
    })
  }

  return {
    get kind() { return inner.kind },
    async detect() {
      const res = await inner.detect()
      if (syncCurrentFromVersion(res.version ?? inner.version?.())) {
        emitChanged()
      }
      return res
    },
    listModels: () => inner.listModels(),
    ...(inner.catalog ? { catalog: (opts) => inner.catalog!(opts) } : {}),
    ...(inner.defaultModel ? { defaultModel: () => inner.defaultModel!() } : {}),
    capabilities() {
      return mergeAgentCapabilities(inner.capabilities(), current.capabilityOverrides)
    },
    ...(inner.version ? { version: () => inner.version!() } : {}),
    ...(inner.compatibility ? { compatibility: () => inner.compatibility!() } : {}),
    ...(inner.diagnostics ? { diagnostics: () => inner.diagnostics!() } : {}),
    ...(inner.refreshVersion
      ? {
          async refreshVersion() {
            if (reloadProfiles) {
              profiles = reloadProfiles()
            }
            await inner.refreshVersion!()
            if (syncCurrentFromVersion()) {
              emitChanged()
            }
          },
        }
      : {}),
    onCapabilitiesChanged(cb: () => void): () => void {
      listeners.add(cb)
      return () => {
        listeners.delete(cb)
      }
    },
    metadata(): AgentAdapterMetadata {
      const baseMeta = inner.metadata?.()
      return {
        ...(baseMeta ?? {}),
        ...(current.loginHint ? { loginHint: current.loginHint } : {}),
        ...(current.loginCommand ? { loginCommand: current.loginCommand } : {}),
        ...(current.resumeCommand ? { resumeCommand: current.resumeCommand } : {}),
        ...(current.defaultModes && current.defaultModes.length > 0 ? { defaultModes: current.defaultModes } : {}),
      }
    },
    ...(inner.listSessions ? { listSessions: (cwd?: string) => inner.listSessions!(cwd) } : {}),
    ...(inner.askSide ? { askSide: (opts) => inner.askSide!(opts) } : {}),
    ...(inner.forkOffline ? { forkOffline: (ref, boundary, opts) => inner.forkOffline!(ref, boundary, opts) } : {}),
    ...(inner.probeCapabilities ? { probeCapabilities: () => inner.probeCapabilities!() } : {}),
    ...(inner.listCommands ? { listCommands: (opts) => inner.listCommands!(opts) } : {}),
    open: (opts) => inner.open(opts),
    ...(inner.configure ? { configure: (opts) => inner.configure!(opts) } : {}),
    ...(inner.suggestTitle ? { suggestTitle: (snapshot) => inner.suggestTitle!(snapshot) } : {}),
    ...(inner.syncTitle ? { syncTitle: (engineRef, title, cwd) => inner.syncTitle!(engineRef, title, cwd) } : {}),
    ...(inner.loadHistory ? { loadHistory: (engineRef, opts) => inner.loadHistory!(engineRef, opts) } : {}),
    ...(inner.prepareTerminalHandoff ? { prepareTerminalHandoff: (opts) => inner.prepareTerminalHandoff!(opts) } : {}),
    async dispose() {
      try { innerUnsub?.() } catch { /* ignore */ }
      innerUnsub = undefined
      listeners.clear()
      await inner.dispose()
    },
  }
}

/** Return extra user-configured structured agent profiles (`extends: 'claude' | 'codex'`, excluding built-in `'claude'`/`'codex'`). */
export function listCustomStructuredProfiles(profiles?: readonly AgentProfileConfig[]): ResolvedStructuredProfile[] {
  if (!profiles || profiles.length === 0) return []
  const out: ResolvedStructuredProfile[] = []
  for (const p of profiles) {
    if (p.enabled === false || p.id === 'claude' || p.id === 'codex') continue
    const resolved = resolveStructuredProfile(p.id, profiles)
    if (resolved) out.push(resolved)
  }
  return out
}

/** Instantiate the appropriate adapter for any known agent id (`claude`, `codex`, built-in ACP, profile-extended, or custom ACP). */
export function createRegisteredAdapter(
  id: string,
  opts: {
    command?: string
    args?: string[]
    env?: Record<string, string>
    mode?: PermissionTier
    ownership?: ProviderOwnershipJournal
    customSpecs?: readonly CustomAcpAgentConfig[]
    profiles?: readonly AgentProfileConfig[]
    reloadProfiles?: (() => readonly AgentProfileConfig[]) | undefined
    remote?: RemoteSpawnTransport
    defaultCwd?: string
    extraSearchDirs?: readonly string[]
  } = {},
): AgentAdapter {
  const effectiveReloadProfiles = opts.reloadProfiles ?? (opts.profiles === undefined ? () => loadAgentProfilesFile() : undefined)
  const structuredProfile = resolveStructuredProfile(id, opts.profiles)
  if (structuredProfile) {
    // Pass ONLY caller `opts.env` in `spec.env` (never pre-bake `structuredProfile.env`), so
    // `claude.ts` and `codex.ts` cleanly layer `base profile.env -> versionRules[].env -> caller spec.env`.
    const callerEnv = opts.env && Object.keys(opts.env).length > 0 ? { ...opts.env } : undefined
    const baseAdapter = structuredProfile.baseRuntime === 'claude'
      ? createClaudeAdapter(
          {
            command: opts.command ?? structuredProfile.baseRuntime,
            ...(opts.args && opts.args.length > 0 ? { args: [...opts.args] } : {}),
            ...(callerEnv ? { env: callerEnv } : {}),
          },
          {
            ...(opts.ownership ? { ownership: opts.ownership } : {}),
            ...(opts.remote ? { remote: opts.remote, transport: 'stream-json' } : {}),
            ...(opts.extraSearchDirs ? { extraSearchDirs: opts.extraSearchDirs } : {}),
            profile: structuredProfile.profile,
            profileId: structuredProfile.id,
            ...(effectiveReloadProfiles ? { reloadProfiles: effectiveReloadProfiles } : {}),
          },
        )
      : createCodexAdapter(
          {
            command: opts.command ?? structuredProfile.baseRuntime,
            ...(opts.args && opts.args.length > 0 ? { args: [...opts.args] } : {}),
            ...(callerEnv ? { env: callerEnv } : {}),
          },
          {
            ...(opts.ownership ? { ownership: opts.ownership } : {}),
            ...(opts.remote ? { remote: opts.remote } : {}),
            ...(opts.extraSearchDirs ? { extraSearchDirs: opts.extraSearchDirs } : {}),
            profile: structuredProfile,
            ...(effectiveReloadProfiles ? { reloadProfiles: effectiveReloadProfiles } : {}),
          },
        )
    return wrapStructuredAdapterWithProfile(
      baseAdapter,
      structuredProfile,
      opts.profiles ?? [],
      effectiveReloadProfiles,
    )
  }
  if (id === 'claude') {
    return createClaudeAdapter(
      {
        command: opts.command ?? 'claude',
        ...(opts.args && opts.args.length > 0 ? { args: [...opts.args] } : {}),
        ...(opts.env ? { env: opts.env } : {}),
      },
      {
        ...(opts.ownership ? { ownership: opts.ownership } : {}),
        ...(opts.remote ? { remote: opts.remote, transport: 'stream-json' } : {}),
        ...(opts.extraSearchDirs ? { extraSearchDirs: opts.extraSearchDirs } : {}),
        ...(effectiveReloadProfiles ? { reloadProfiles: effectiveReloadProfiles } : {}),
      },
    )
  }
  if (id === 'codex') {
    return createCodexAdapter(
      {
        command: opts.command ?? 'codex',
        ...(opts.args && opts.args.length > 0 ? { args: [...opts.args] } : {}),
        ...(opts.env ? { env: opts.env } : {}),
      },
      {
        ...(opts.ownership ? { ownership: opts.ownership } : {}),
        ...(opts.remote ? { remote: opts.remote } : {}),
        ...(opts.extraSearchDirs ? { extraSearchDirs: opts.extraSearchDirs } : {}),
        ...(effectiveReloadProfiles ? { reloadProfiles: effectiveReloadProfiles } : {}),
      },
    )
  }
  if (id === 'dsh') {
    throw new Error("Agent id 'dsh' is reserved for the built-in DSH Super Agent host; use 'dsh-acp' for a locally installed DeepSeek Harness CLI")
  }
  if (getAcpAgentSpec(id, opts.customSpecs, opts.profiles)) {
    return createDialectAcpAdapter(id, {
      ...opts,
      ...(effectiveReloadProfiles ? { reloadProfiles: effectiveReloadProfiles } : {}),
    })
  }
  throw new Error(`Unsupported agent id: ${id}`)
}
