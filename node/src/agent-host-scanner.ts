/**
 * Host-side CLI & ACP Agent Scanner and Persistent Dynamic Registry for any DeviceNode
 * (Linux servers running `anywhereai-chief`, headless nodes, and desktop/Mac nodes alike).
 *
 * Scans `claude`, `codex`, custom structured profiles, and all built-in + custom ACP dialects
 * (`antigravity`, `cursor`, `gemini`, `opencode`, etc.) under the configured `cliHomeDir` and
 * `extraSearchDirs`, and persists enabled IDs atomically to `<stateDir>/cli-agents.json`.
 */
import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import type { CliDiagnostic, CliProbeStatus, ScannedDeviceAgent } from '@anywhereai/protocol'
import { readJsonFile, writeFileAtomic } from './fsutil.ts'
import { cleanEnv, findExecutable, getCommonSearchDirs, getSearchDirs, refreshSearchDirs, resolveSpawnLaunch } from './adapters/env.ts'
import { buildProbeFailureDiagnostics, CliDiagnosticsCollector, getStructuredCliSpec, sanitizeCliDiagnostics, STRUCTURED_CLI_SPECS } from './adapters/cli-specs.ts'
import { evaluateCliVersionCompat, parseAgentCliVersion, probeCliVersion } from './adapters/cli-version.ts'
import {
  compileVersionPattern,
  getAcpAgentSpec,
  loadAgentProfilesFile,
  probeStructuredProfileAuth,
  resolveStructuredMinimumPolicy,
  resolveStructuredProfile,
  validateCustomAcpAgent,
  type AgentProfileConfig,
  type CustomAcpAgentConfig,
} from './adapters/index.ts'
import {
  createRegisteredAdapter,
  isKnownAgentId,
  KNOWN_PROFILE_BASE_IDS,
  listCustomStructuredProfiles,
  scanInstalledAcpAgents,
} from './adapters/registry.ts'
import type { ProviderOwnershipJournal } from './runtime/ownership-journal.ts'
import type { AgentAdapter } from './adapters/types.ts'

const RESERVED_BUILTIN_IDS = new Set(['dsh', 'ds-bot', 'chief', 'ag_chief'])

export function isReservedBuiltinAgentId(id: string): boolean {
  const norm = id.trim().toLowerCase()
  return norm.length === 0 || RESERVED_BUILTIN_IDS.has(norm)
}

export interface PersistedCliAgentsFile {
  version: 1
  enabledIds: string[]
  customAcpAgents: CustomAcpAgentConfig[]
  updatedAt?: number | undefined
}

const PersistedSchema = z.object({
  version: z.literal(1).optional(),
  enabledIds: z.array(z.string().min(1).max(120)).max(100).default([]),
  customAcpAgents: z.array(z.unknown()).max(50).optional(),
  updatedAt: z.number().int().optional(),
})

export function readPersistedCliAgents(filePath: string): PersistedCliAgentsFile {
  const raw = readJsonFile(filePath)
  const parsed = PersistedSchema.safeParse(raw)
  if (!parsed.success) {
    return { version: 1, enabledIds: [], customAcpAgents: [] }
  }
  const enabledIds = [...new Set(
    parsed.data.enabledIds
      .map((id) => id.trim())
      .filter((id) => id.length > 0 && !isReservedBuiltinAgentId(id)),
  )]
  const customAcpAgents: CustomAcpAgentConfig[] = []
  for (const item of parsed.data.customAcpAgents ?? []) {
    try {
      const valid = validateCustomAcpAgent(item)
      if (!isReservedBuiltinAgentId(valid.id)) customAcpAgents.push(valid)
    } catch { /* skip malformed entry */ }
  }
  return {
    version: 1,
    enabledIds,
    customAcpAgents,
    ...(parsed.data.updatedAt !== undefined ? { updatedAt: parsed.data.updatedAt } : {}),
  }
}

export function writePersistedCliAgents(filePath: string, data: Omit<PersistedCliAgentsFile, 'version'>): void {
  const payload: PersistedCliAgentsFile = {
    version: 1,
    enabledIds: [...new Set(data.enabledIds.map((id) => id.trim()).filter((id) => id.length > 0 && !isReservedBuiltinAgentId(id)))],
    customAcpAgents: data.customAcpAgents,
    updatedAt: data.updatedAt ?? Date.now(),
  }
  writeFileAtomic(filePath, `${JSON.stringify(payload, null, 2)}\n`)
}

export interface HostCliScanOptions {
  homeDir?: string | undefined
  aaHomeDir?: string | undefined
  extraSearchDirs?: readonly string[] | undefined
  searchPath?: string | undefined
  env?: Readonly<Record<string, string>> | undefined
  selectedIds?: readonly string[] | undefined
  customSpecs?: readonly CustomAcpAgentConfig[] | undefined
  profiles?: readonly AgentProfileConfig[] | undefined
  includeMissing?: boolean | undefined
  skipShellRefresh?: boolean | undefined
  force?: boolean | undefined
  onWarn?: ((message: string) => void) | undefined
}

function sanitizeScannedDiagnostics(list: readonly CliDiagnostic[] | undefined): CliDiagnostic[] | undefined {
  return sanitizeCliDiagnostics(list, 16)
}

/** Clamp every field of a scanned CLI/ACP agent card to `ScannedDeviceAgentSchema` wire limits. */
export function clampScannedDeviceAgent(card: ScannedDeviceAgent): ScannedDeviceAgent {
  const id = String(card.id ?? '').trim().slice(0, 200)
  const name = String(card.name ?? id).trim().slice(0, 200) || id
  const command = card.command !== undefined ? String(card.command).slice(0, 400) : undefined
  const args = Array.isArray(card.args)
    ? card.args.slice(0, 40).map((a) => String(a).slice(0, 400))
    : undefined
  const path = card.path !== undefined ? String(card.path).slice(0, 4_096) : undefined
  const version = card.version !== undefined ? String(card.version).slice(0, 200) : undefined
  const minimumVersion = card.minimumVersion !== undefined ? String(card.minimumVersion).slice(0, 100) : undefined
  const compatWarning = card.compatWarning !== undefined ? String(card.compatWarning).slice(0, 500) : undefined
  const upgradeHint = card.upgradeHint !== undefined ? String(card.upgradeHint).slice(0, 300) : undefined
  const diagnostics = sanitizeScannedDiagnostics(card.diagnostics)
  const extendsId = card.extends !== undefined ? String(card.extends).slice(0, 120) : undefined
  const loginHint = card.loginHint !== undefined ? String(card.loginHint).slice(0, 500) : undefined
  const loginCommand = card.loginCommand !== undefined ? String(card.loginCommand).slice(0, 300) : undefined
  const resumeCommand = card.resumeCommand !== undefined ? String(card.resumeCommand).slice(0, 300) : undefined
  const installHint = card.installHint !== undefined ? String(card.installHint).slice(0, 500) : undefined
  const error = card.error !== undefined ? String(card.error).slice(0, 200) : undefined
  return {
    id,
    name,
    ...(command !== undefined ? { command } : {}),
    ...(args !== undefined ? { args } : {}),
    installed: Boolean(card.installed),
    ...(path !== undefined ? { path } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(card.compatStatus !== undefined ? { compatStatus: card.compatStatus } : {}),
    ...(minimumVersion !== undefined ? { minimumVersion } : {}),
    ...(compatWarning !== undefined ? { compatWarning } : {}),
    ...(upgradeHint !== undefined ? { upgradeHint } : {}),
    ...(card.probeStatus !== undefined ? { probeStatus: card.probeStatus } : {}),
    ...(diagnostics !== undefined ? { diagnostics } : {}),
    selected: Boolean(card.selected),
    ...(card.readiness !== undefined ? { readiness: card.readiness } : {}),
    ...(card.configured !== undefined ? { configured: card.configured } : {}),
    ...(card.signedIn !== undefined ? { signedIn: card.signedIn } : {}),
    ...(card.transport !== undefined ? { transport: card.transport } : {}),
    ...(card.custom !== undefined ? { custom: card.custom } : {}),
    ...(extendsId !== undefined ? { extends: extendsId } : {}),
    ...(loginHint !== undefined ? { loginHint } : {}),
    ...(loginCommand !== undefined ? { loginCommand } : {}),
    ...(resumeCommand !== undefined ? { resumeCommand } : {}),
    ...(installHint !== undefined ? { installHint } : {}),
    ...(error !== undefined ? { error } : {}),
  }
}

function dedupeDirs(dirs: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const d of dirs) {
    const clean = d?.trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}

function hasClaudeLocalAuth(home: string, env: Record<string, string>): boolean {
  if (env['ANTHROPIC_API_KEY']?.trim() || env['ANTHROPIC_AUTH_TOKEN']?.trim() || env['CLAUDE_CODE_OAUTH_TOKEN']?.trim()) {
    return true
  }
  const cfgDir = env['CLAUDE_CONFIG_DIR']?.trim() || join(home, '.claude')
  for (const cand of [join(cfgDir, '.credentials.json'), join(cfgDir, 'credentials.json')]) {
    try {
      if (existsSync(cand) && readFileSync(cand, 'utf8').trim().length > 2) return true
    } catch { /* ignore */ }
  }
  return false
}

async function probeClaudeSignedIn(bin: string, home: string, extraEnv: Record<string, string>): Promise<'yes' | 'no' | 'unknown'> {
  if (hasClaudeLocalAuth(home, extraEnv)) return 'yes'
  const env = cleanEnv(process.env, { HOME: home, ...extraEnv })
  const launch = resolveSpawnLaunch(bin, ['auth', 'status', '--json'])
  return new Promise<'yes' | 'no' | 'unknown'>((resolve) => {
    try {
      execFile(launch.file, launch.args, { encoding: 'utf8', timeout: 4_000, env, windowsHide: true, ...(launch.options ?? {}) }, (err, stdout, stderr) => {
        const text = `${String(stdout ?? '')}\n${String(stderr ?? '')}`.trim()
        try {
          const parsed = JSON.parse(String(stdout ?? '')) as { loggedIn?: unknown; authenticated?: unknown }
          if (parsed && typeof parsed === 'object') {
            if (parsed.loggedIn === true || parsed.authenticated === true) { resolve('yes'); return }
            if (parsed.loggedIn === false || parsed.authenticated === false) { resolve('no'); return }
          }
        } catch { /* fall through */ }
        if (!err && /"loggedIn"\s*:\s*true|logged\s+in/i.test(text)) { resolve('yes'); return }
        if (/not\s+logged\s+in|"loggedIn"\s*:\s*false/i.test(text)) { resolve('no'); return }
        resolve('unknown')
      })
    } catch {
      resolve('unknown')
    }
  })
}

function hasCodexLocalAuth(home: string, env: Record<string, string>): boolean {
  if (env['OPENAI_API_KEY']?.trim()) return true
  const codexHome = env['CODEX_HOME']?.trim() || join(home, '.codex')
  for (const cand of [join(codexHome, 'auth.json'), join(codexHome, 'config.toml')]) {
    try {
      if (!existsSync(cand)) continue
      const text = readFileSync(cand, 'utf8').trim()
      if (cand.endsWith('auth.json') && text.length > 2 && text !== '{}') return true
      if (cand.endsWith('config.toml') && /\b(model_provider|api_key|base_url)\b/i.test(text)) return true
    } catch { /* ignore */ }
  }
  return false
}

export function loadSafeHostAgentProfiles(
  homeDir: string,
  aaHomeDir?: string,
  onWarn?: (message: string) => void,
): AgentProfileConfig[] {
  try {
    return loadAgentProfilesFile({
      homeDir,
      ...(aaHomeDir ? { aaHomeDir } : {}),
      knownBaseIds: KNOWN_PROFILE_BASE_IDS,
      onWarn: (message) => {
        if (onWarn) onWarn(message)
        else console.warn(`[agent-host-scanner] agent-profiles.json warning: ${message}`)
      },
    }).filter((p) => p && !isReservedBuiltinAgentId(p.id))
  } catch (err) {
    const msg = `Failed to load agent profiles: ${err instanceof Error ? err.message : String(err)}`
    if (onWarn) onWarn(msg)
    else console.warn(`[agent-host-scanner] ${msg}`)
    return []
  }
}

export function buildHostCliSearchDirs(opts: {
  homeDir: string
  extraSearchDirs?: readonly string[] | undefined
  searchPath?: string | undefined
}): string[] {
  const basePath = opts.searchPath ?? (process.env['PATH'] ?? process.env['Path'] ?? '')
  const discovered = getSearchDirs(opts.homeDir, {
    basePath,
    extraDirs: opts.extraSearchDirs ? [...opts.extraSearchDirs] : [],
    includeShellPath: true,
  })
  return dedupeDirs([
    ...(opts.extraSearchDirs ?? []),
    ...discovered,
    ...(process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : process.platform === 'linux' ? ['/usr/local/bin', '/usr/bin'] : []),
  ])
}

/**
 * Scan installed CLI (`claude`, `codex`, structured profiles) and ACP (`antigravity`, `cursor`, `gemini`, ...)
 * agents on this host without side effects. Returns Desktop-compatible `ScannedDeviceAgent[]`.
 */
export async function scanHostCliAgents(opts: HostCliScanOptions = {}): Promise<ScannedDeviceAgent[]> {
  if (!opts.skipShellRefresh) {
    await refreshSearchDirs(opts.force ? { force: true } : undefined).catch(() => undefined)
  }
  const home = opts.homeDir?.trim() || homedir()
  const basePath = opts.searchPath ?? (process.env['PATH'] ?? process.env['Path'] ?? '')
  const searchDirs = buildHostCliSearchDirs({
    homeDir: home,
    extraSearchDirs: opts.extraSearchDirs,
    searchPath: basePath,
  })
  const selectedSet = new Set((opts.selectedIds ?? []).map((id) => id.trim()).filter(Boolean))
  const extraEnv: Record<string, string> = { HOME: home, ...(opts.env ?? {}) }
  const customSpecs = (opts.customSpecs ?? []).filter((c) => c && !isReservedBuiltinAgentId(c.id))
  const profiles = opts.profiles ?? loadSafeHostAgentProfiles(home, opts.aaHomeDir, opts.onWarn)
  const includeMissing = opts.includeMissing !== false

  const structuredBase = await Promise.all(
    (['claude', 'codex'] as const).map(async (id): Promise<ScannedDeviceAgent> => {
      const spec = STRUCTURED_CLI_SPECS[id]
      const profile = resolveStructuredProfile(id, profiles)
      const name = profile?.name || spec.name
      const cmdCandidates = profile?.commands && profile.commands.length > 0
        ? [...profile.commands]
        : [profile?.command || id]
      const loginHint = profile?.loginHint ?? spec.loginHint
      const loginCommand = profile?.loginCommand ?? spec.loginCommand
      const installHint = profile?.installHint ?? spec.installHint
      const profilePath = profile?.env?.['PATH'] ?? profile?.env?.['Path']
      const effectiveSearchPath = profilePath ? `${profilePath}${process.platform === 'win32' ? ';' : ':'}${basePath}` : basePath
      let bin: string | undefined
      let matchedCmd = cmdCandidates[0] ?? id
      for (const cand of cmdCandidates) {
        const hit = findExecutable(cand, effectiveSearchPath, searchDirs)
        if (hit) {
          bin = hit
          matchedCmd = cand
          break
        }
      }
      if (!bin) {
        return {
          id,
          name,
          command: matchedCmd,
          installed: false,
          probeStatus: 'missing',
          ...(installHint ? { upgradeHint: installHint.slice(0, 300) } : {}),
          selected: selectedSet.has(id),
          readiness: 'unavailable',
          configured: false,
          loginHint,
          loginCommand,
          ...(profile?.resumeCommand ? { resumeCommand: profile.resumeCommand } : spec.resumeCommand ? { resumeCommand: spec.resumeCommand } : {}),
          installHint,
        }
      }
      const mergedEnv: Record<string, string> = { ...extraEnv, ...(profile?.env ?? {}) }
      const baseParser = compileVersionPattern(profile?.versionPattern)
      const p = await probeCliVersion({
        agentId: id,
        executable: bin,
        ...(profile?.versionArgs ? { versionArgs: profile.versionArgs } : {}),
        ...(baseParser ? { customParser: baseParser } : {}),
        env: mergedEnv,
      }).catch(() => ({
        ok: false,
        status: 'missing' as const,
        rawVersion: undefined as string | undefined,
        parsedVersion: undefined as string | undefined,
        rawOutput: undefined as string | undefined,
        exitCode: undefined as number | null | undefined,
      }))
      if (!p.ok) {
        const probeStatus: CliProbeStatus = p.status ?? 'missing'
        const diagnostics = buildProbeFailureDiagnostics(name, probeStatus, p.exitCode)
        return {
          id,
          name,
          command: matchedCmd,
          installed: false,
          path: bin,
          probeStatus,
          ...(installHint ? { upgradeHint: installHint.slice(0, 300) } : {}),
          diagnostics,
          selected: selectedSet.has(id),
          readiness: 'unavailable',
          configured: false,
          error: 'E_AGENT_UNAVAILABLE',
          loginHint,
          loginCommand,
          ...(profile?.resumeCommand ? { resumeCommand: profile.resumeCommand } : spec.resumeCommand ? { resumeCommand: spec.resumeCommand } : {}),
          installHint,
        }
      }
      let versionStr = (p.parsedVersion ?? p.rawVersion)?.slice(0, 200)
      const versionedProfile = versionStr ? (resolveStructuredProfile(id, profiles, versionStr) ?? profile) : profile
      const effParser = compileVersionPattern(versionedProfile?.versionPattern) ?? baseParser
      if (effParser && effParser !== baseParser && p.rawOutput) {
        const reparsed = parseAgentCliVersion(id, p.rawOutput, { command: bin, customParser: effParser })
        if (reparsed) versionStr = reparsed.slice(0, 200)
      }
      const effInstallHint = versionedProfile?.installHint ?? installHint
      const minPolicy = resolveStructuredMinimumPolicy(versionedProfile, spec.minimumVersions)
      const hasProfileMinOverride = Boolean(
        versionedProfile?.minimumVersion
        || (versionedProfile?.minimumVersions && versionedProfile.minimumVersions.length > 0),
      )
      const outdatedBelow = !hasProfileMinOverride ? spec.outdatedBelow : undefined
      const compat = evaluateCliVersionCompat(versionStr, {
        agentId: id,
        agentName: name,
        command: bin,
        ...(effParser ? { customParser: effParser } : {}),
        ...(minPolicy ? { minimumVersions: [...minPolicy] } : {}),
        ...(outdatedBelow ? { outdatedBelow } : {}),
        ignoreMinimumVersion: versionedProfile?.ignoreMinimumVersion,
        installHint: effInstallHint,
      })
      const effectiveEnv: Record<string, string> = { ...extraEnv, ...(versionedProfile?.env ?? {}) }
      const declaredAuth = await probeStructuredProfileAuth(versionedProfile, bin, { env: effectiveEnv })
      const signedIn: 'yes' | 'no' | 'unknown' = declaredAuth !== undefined
        ? declaredAuth
        : id === 'claude'
          ? await probeClaudeSignedIn(bin, home, effectiveEnv)
          : (hasCodexLocalAuth(home, effectiveEnv) ? 'yes' : 'unknown')
      const readiness: 'ready' | 'needs_login' = signedIn === 'no' ? 'needs_login' : 'ready'
      const upgradeHint = (
        compat.upgradeHint
        ?? (compat.status === 'outdated' || compat.status === 'too_old' ? effInstallHint : undefined)
      )?.slice(0, 300)
      return {
        id,
        name,
        command: matchedCmd,
        installed: true,
        path: bin,
        probeStatus: 'ok',
        ...(versionStr ? { version: versionStr } : {}),
        compatStatus: compat.status,
        ...(compat.minimumVersion ? { minimumVersion: compat.minimumVersion.slice(0, 100) } : {}),
        ...(compat.warning ? { compatWarning: compat.warning.slice(0, 500) } : {}),
        ...(upgradeHint ? { upgradeHint } : {}),
        selected: selectedSet.has(id),
        readiness,
        configured: readiness === 'ready',
        ...(signedIn !== 'unknown' ? { signedIn } : {}),
        loginHint: versionedProfile?.loginHint ?? loginHint,
        loginCommand: versionedProfile?.loginCommand ?? loginCommand,
        ...(versionedProfile?.resumeCommand ? { resumeCommand: versionedProfile.resumeCommand } : spec.resumeCommand ? { resumeCommand: spec.resumeCommand } : {}),
        installHint: effInstallHint,
      }
    }),
  )

  const extraStructuredProfiles = listCustomStructuredProfiles(profiles)
  const extraStructured = await Promise.all(
    extraStructuredProfiles.map(async (sp): Promise<ScannedDeviceAgent> => {
      const baseSpec = getStructuredCliSpec(sp.baseRuntime)
      const baseInstallHint = sp.installHint ?? baseSpec?.installHint
      const cmdCandidates = sp.commands && sp.commands.length > 0
        ? [...sp.commands]
        : [sp.command || sp.baseRuntime]
      const profilePath = sp.env?.['PATH'] ?? sp.env?.['Path']
      const effectiveSearchPath = profilePath ? `${profilePath}${process.platform === 'win32' ? ';' : ':'}${basePath}` : basePath
      let bin: string | undefined
      let matchedCmd = cmdCandidates[0] ?? sp.baseRuntime
      for (const cand of cmdCandidates) {
        const hit = findExecutable(cand, effectiveSearchPath, searchDirs)
        if (hit) {
          bin = hit
          matchedCmd = cand
          break
        }
      }
      if (!bin) {
        return {
          id: sp.id,
          name: sp.name || sp.id,
          command: matchedCmd,
          installed: false,
          probeStatus: 'missing',
          ...(baseInstallHint ? { upgradeHint: baseInstallHint.slice(0, 300), installHint: baseInstallHint } : {}),
          custom: true,
          extends: sp.baseRuntime,
          selected: selectedSet.has(sp.id),
          readiness: 'unavailable',
          configured: false,
          ...(sp.loginHint ? { loginHint: sp.loginHint } : {}),
          ...(sp.loginCommand ? { loginCommand: sp.loginCommand } : {}),
          ...(sp.resumeCommand ? { resumeCommand: sp.resumeCommand } : {}),
        }
      }
      const mergedEnv: Record<string, string> = { ...extraEnv, ...(sp.env ?? {}) }
      const baseParser = compileVersionPattern(sp.versionPattern)
      const p = await probeCliVersion({
        agentId: sp.baseRuntime,
        executable: bin,
        ...(sp.versionArgs ? { versionArgs: sp.versionArgs } : {}),
        ...(baseParser ? { customParser: baseParser } : {}),
        env: mergedEnv,
      }).catch(() => ({
        ok: false,
        status: 'missing' as const,
        rawVersion: undefined as string | undefined,
        parsedVersion: undefined as string | undefined,
        rawOutput: undefined as string | undefined,
        exitCode: undefined as number | null | undefined,
      }))
      if (!p.ok) {
        const probeStatus: CliProbeStatus = p.status ?? 'missing'
        const diagnostics = buildProbeFailureDiagnostics(sp.name || sp.id, probeStatus, p.exitCode)
        return {
          id: sp.id,
          name: sp.name || sp.id,
          command: matchedCmd,
          installed: false,
          path: bin,
          probeStatus,
          ...(baseInstallHint ? { upgradeHint: baseInstallHint.slice(0, 300), installHint: baseInstallHint } : {}),
          diagnostics,
          error: 'E_AGENT_UNAVAILABLE',
          custom: true,
          extends: sp.baseRuntime,
          selected: selectedSet.has(sp.id),
          readiness: 'unavailable',
          configured: false,
          ...(sp.loginHint ? { loginHint: sp.loginHint } : {}),
          ...(sp.loginCommand ? { loginCommand: sp.loginCommand } : {}),
          ...(sp.resumeCommand ? { resumeCommand: sp.resumeCommand } : {}),
        }
      }
      let versionStr = (p.parsedVersion ?? p.rawVersion)?.slice(0, 200)
      const resolved = versionStr ? (resolveStructuredProfile(sp.id, profiles, versionStr) ?? sp) : sp
      const effParser = compileVersionPattern(resolved.versionPattern) ?? baseParser
      if (effParser && effParser !== baseParser && p.rawOutput) {
        const reparsed = parseAgentCliVersion(sp.baseRuntime, p.rawOutput, { command: bin, customParser: effParser })
        if (reparsed) versionStr = reparsed.slice(0, 200)
      }
      const effInstallHint = resolved.installHint ?? baseInstallHint
      const minPolicy = resolveStructuredMinimumPolicy(resolved, baseSpec?.minimumVersions)
      const hasProfileMinOverride = Boolean(
        resolved.minimumVersion
        || (resolved.minimumVersions && resolved.minimumVersions.length > 0),
      )
      const outdatedBelow = !hasProfileMinOverride ? baseSpec?.outdatedBelow : undefined
      const compat = evaluateCliVersionCompat(versionStr, {
        agentId: sp.baseRuntime,
        agentName: resolved.name || sp.id,
        command: bin,
        ...(effParser ? { customParser: effParser } : {}),
        ...(minPolicy ? { minimumVersions: [...minPolicy] } : {}),
        ...(outdatedBelow ? { outdatedBelow } : {}),
        ignoreMinimumVersion: resolved.ignoreMinimumVersion,
        ...(effInstallHint ? { installHint: effInstallHint } : {}),
      })
      const effectiveEnv: Record<string, string> = { ...extraEnv, ...(resolved.env ?? {}) }
      const signedIn = await probeStructuredProfileAuth(resolved, bin, { env: effectiveEnv })
      const readiness: 'ready' | 'needs_login' = signedIn === 'no' ? 'needs_login' : 'ready'
      const upgradeHint = (
        compat.upgradeHint
        ?? (compat.status === 'outdated' || compat.status === 'too_old' ? effInstallHint : undefined)
      )?.slice(0, 300)
      return {
        id: sp.id,
        name: resolved.name || sp.id,
        command: matchedCmd,
        installed: true,
        path: bin,
        probeStatus: 'ok',
        ...(versionStr ? { version: versionStr } : {}),
        compatStatus: compat.status,
        ...(compat.minimumVersion ? { minimumVersion: compat.minimumVersion.slice(0, 100) } : {}),
        ...(compat.warning ? { compatWarning: compat.warning.slice(0, 500) } : {}),
        ...(upgradeHint ? { upgradeHint } : {}),
        custom: true,
        extends: sp.baseRuntime,
        selected: selectedSet.has(sp.id),
        readiness,
        configured: readiness === 'ready',
        ...(signedIn && signedIn !== 'unknown' ? { signedIn } : {}),
        ...(resolved.loginHint ? { loginHint: resolved.loginHint } : {}),
        ...(resolved.loginCommand ? { loginCommand: resolved.loginCommand } : {}),
        ...(resolved.resumeCommand ? { resumeCommand: resolved.resumeCommand } : {}),
        ...(effInstallHint ? { installHint: effInstallHint } : {}),
      }
    }),
  )

  const acpScanned = await scanInstalledAcpAgents({
    homeDir: home,
    includeMissing: true,
    customSpecs,
    profiles,
    skipShellRefresh: true,
    searchPath: basePath,
    extraSearchDirs: searchDirs,
    env: extraEnv,
  })
  const acpCards: ScannedDeviceAgent[] = acpScanned
    .filter((a) => !isReservedBuiltinAgentId(a.id))
    .map((a) => {
      const ext = a as { probeStatus?: CliProbeStatus; upgradeHint?: string; diagnostics?: CliDiagnostic[] }
      const probeStatus: CliProbeStatus = ext.probeStatus ?? (a.installed ? 'ok' : 'missing')
      const rawUpgradeHint = a.installed
        ? (a.compatStatus === 'outdated' || a.compatStatus === 'too_old' ? (ext.upgradeHint ?? a.installHint) : undefined)
        : (ext.upgradeHint ?? a.installHint)
      const upgradeHint = rawUpgradeHint?.slice(0, 300)
      const rawDiagnostics = Array.isArray(ext.diagnostics) && ext.diagnostics.length > 0
        ? ext.diagnostics
        : (!a.installed && a.path && probeStatus !== 'missing' && probeStatus !== 'ok'
            ? buildProbeFailureDiagnostics(a.name || a.id, probeStatus)
            : undefined)
      const diagnostics = sanitizeScannedDiagnostics(rawDiagnostics)
      return {
        id: a.id,
        name: a.name,
        command: a.command,
        ...(Array.isArray(a.args) ? { args: a.args } : {}),
        installed: a.installed,
        ...(a.path ? { path: a.path } : {}),
        probeStatus,
        ...(a.version ? { version: a.version.slice(0, 200) } : {}),
        ...(a.compatStatus ? { compatStatus: a.compatStatus } : {}),
        ...(a.minimumVersion ? { minimumVersion: a.minimumVersion.slice(0, 100) } : {}),
        ...(a.compatWarning ? { compatWarning: a.compatWarning.slice(0, 500) } : {}),
        ...(upgradeHint ? { upgradeHint } : {}),
        ...(diagnostics ? { diagnostics } : {}),
        selected: selectedSet.has(a.id),
        readiness: !a.installed ? 'unavailable' : a.signedIn === 'no' ? 'needs_login' : 'ready',
        configured: a.installed && a.signedIn !== 'no',
        ...(a.signedIn && a.signedIn !== 'unknown' ? { signedIn: a.signedIn } : {}),
        transport: 'acp',
        ...(a.custom ? { custom: true } : {}),
        ...(a.extends ? { extends: a.extends } : {}),
        ...(a.loginHint ? { loginHint: a.loginHint } : {}),
        ...(a.loginCommand ? { loginCommand: a.loginCommand } : {}),
        ...(a.resumeCommand ? { resumeCommand: a.resumeCommand } : {}),
        ...(a.installHint ? { installHint: a.installHint } : {}),
      }
    })

  const all = [...structuredBase, ...extraStructured, ...acpCards].map(clampScannedDeviceAgent)
  return includeMissing ? all : all.filter((a) => a.installed)
}

export interface BuildDynamicCliAgentOptions {
  homeDir: string
  aaHomeDir?: string | undefined
  defaultCwd: string
  command?: string | undefined
  extraSearchDirs?: readonly string[] | undefined
  cliEnv?: Readonly<Record<string, string>> | undefined
  ownership?: ProviderOwnershipJournal | undefined
  customSpecs?: readonly CustomAcpAgentConfig[] | undefined
  profiles?: readonly AgentProfileConfig[] | undefined
  onWarn?: ((message: string) => void) | undefined
}

/** Instantiate a live CLI/ACP `AgentEntry` (`kind: 'cli'`) for any valid scanned/known agent id on this host. */
export function buildDynamicCliAgent(
  id: string,
  opts: BuildDynamicCliAgentOptions,
): { id: string; name: string; kind: 'cli'; adapter: AgentAdapter } {
  const cleanId = id.trim()
  if (isReservedBuiltinAgentId(cleanId)) {
    throw new Error(`Agent id "${cleanId}" is reserved for the built-in Super Agent runtime`)
  }
  const profiles = opts.profiles ?? loadSafeHostAgentProfiles(opts.homeDir, opts.aaHomeDir, opts.onWarn)
  const customSpecs = (opts.customSpecs ?? []).filter((c) => c && !isReservedBuiltinAgentId(c.id))
  if (!isKnownAgentId(cleanId, customSpecs, profiles)) {
    throw new Error(`Unknown CLI/ACP agent id: ${cleanId}`)
  }

  // Never freeze a boot-time `PATH` snapshot or boot-time absolute binary path onto dynamic CLI agents:
  // adapters resolve logical commands (`claude`, `codex`, profile commands, ACP spec commands) dynamically
  // against live `PATH` + `getSearchDirs()`, so upgrading/moving a CLI into a new PATH dir works immediately
  // after `recheck({ force: true })` without restarting the node.
  const adapterEnv: Record<string, string> = {
    HOME: opts.homeDir,
    ...(opts.cliEnv ?? {}),
  }
  const homePrefix = opts.homeDir
    ? (opts.homeDir.endsWith('/') || opts.homeDir.endsWith('\\')
        ? opts.homeDir
        : `${opts.homeDir}${process.platform === 'win32' ? '\\' : '/'}`)
    : ''
  const homeSpecificDirs = opts.homeDir && opts.homeDir !== homedir()
    ? getCommonSearchDirs(opts.homeDir, process.env, process.platform, { existingOnly: false }).filter(
        (d) => d === opts.homeDir || d.startsWith(homePrefix),
      )
    : []
  const extraSearchDirs = dedupeDirs([
    ...(opts.extraSearchDirs ?? []),
    ...homeSpecificDirs,
  ])

  let displayName = cleanId
  // Only pass an explicit `command` when directly provided by the caller; user profile `command`/`commands`
  // and `versionRules[].command` are resolved dynamically by `createRegisteredAdapter` via `profiles`.
  const explicitCommand: string | undefined = opts.command?.trim() || undefined
  const sp = resolveStructuredProfile(cleanId, profiles)
  if (cleanId === 'claude' || cleanId === 'codex' || sp) {
    const spec = getStructuredCliSpec(sp?.baseRuntime ?? cleanId)
    displayName = sp?.name || spec?.name || cleanId
  } else {
    const acpSpec = getAcpAgentSpec(cleanId, customSpecs, profiles)
    if (acpSpec) {
      displayName = acpSpec.name || acpSpec.id
    }
  }

  const reloadProfiles = opts.profiles === undefined
    ? () => loadSafeHostAgentProfiles(opts.homeDir, opts.aaHomeDir, opts.onWarn)
    : undefined
  const adapter = createRegisteredAdapter(cleanId, {
    ...(explicitCommand ? { command: explicitCommand } : {}),
    env: adapterEnv,
    defaultCwd: opts.defaultCwd,
    ...(extraSearchDirs.length > 0 ? { extraSearchDirs } : {}),
    ...(opts.ownership ? { ownership: opts.ownership } : {}),
    customSpecs,
    profiles,
    ...(reloadProfiles ? { reloadProfiles } : {}),
  })

  return {
    id: cleanId,
    name: displayName,
    kind: 'cli',
    adapter,
  }
}
