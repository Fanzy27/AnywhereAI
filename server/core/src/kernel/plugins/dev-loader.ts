/**
 * Local Developer Plugin Directory Loader (`AA_PLUGIN_DEV_DIRS`, `0.2.0` Phase 2A).
 *
 * Scans one or more local directories configured via `AA_PLUGIN_DEV_DIRS` for `manifest.json`
 * files (either directly in a listed directory or in immediate child subdirectories), validates
 * each manifest through `PluginManager` (including 64-char wire-name, SDUI, and SemVer engine gates),
 * never grants `trustTier: 'official'`, and wires Sidecar placement metadata (`devDir`).
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { ProtocolError } from '@anywhereai/protocol'
import type { Log } from '../../util/logger.ts'
import type { PluginManager } from './manager.ts'
import type { SidecarHostManager } from './sidecar.ts'
import type { PluginManifest } from './types.ts'

export interface DevPluginLoadItem {
  dir: string
  pluginId: string
  version: string
  status: 'loaded' | 'error'
  error?: string
}

export interface DevPluginLoadResult {
  scannedDirs: string[]
  loaded: DevPluginLoadItem[]
  errors: DevPluginLoadItem[]
}

export function parseDevPluginDirs(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return []
  const parts = raw
    .split(delimiter === ';' ? /[;,]/ : /[:,]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((p) => resolve(p))
  return [...new Set(parts)]
}

function discoverManifestDirs(roots: readonly string[]): string[] {
  const dirs: string[] = []
  for (const root of roots) {
    if (!existsSync(root)) continue
    let st
    try { st = statSync(root) } catch { continue }
    if (!st.isDirectory()) continue
    if (existsSync(join(root, 'manifest.json'))) {
      dirs.push(root)
      continue
    }
    for (const ent of readdirSync(root, { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.name.startsWith('.')) continue
      const sub = join(root, ent.name)
      if (existsSync(join(sub, 'manifest.json'))) {
        dirs.push(sub)
      }
    }
  }
  return dirs
}

/**
 * Verify every requested directory in `requestedRaw` is equal to or strictly contained inside
 * one of the server-configured `allowedRaw` (`AA_PLUGIN_DEV_DIRS`) root directories.
 */
export function assertDevDirsWithinAllowedRoots(requestedRaw: string, allowedRaw: string | undefined): string[] {
  const allowedRoots = parseDevPluginDirs(allowedRaw).map((r) => (existsSync(r) ? realpathSync(r) : r))
  if (allowedRoots.length === 0) {
    throw new ProtocolError('E_FORBIDDEN', 'AA_PLUGIN_DEV_DIRS is not configured on this server')
  }
  const requested = parseDevPluginDirs(requestedRaw)
  for (const dir of requested) {
    const realDir = existsSync(dir) ? realpathSync(dir) : dir
    const ok = allowedRoots.some((root) => {
      if (realDir === root) return true
      const rel = relative(root, realDir)
      return Boolean(rel && !isAbsolute(rel) && !rel.startsWith('..') && !rel.includes(`..${sep}`))
    })
    if (!ok) {
      throw new ProtocolError('E_FORBIDDEN', `requested dev plugin dir "${dir}" is outside configured AA_PLUGIN_DEV_DIRS`)
    }
  }
  return requested
}

export async function loadDevPluginsFromDirs(opts: {
  rawDirs: string | undefined
  plugins: PluginManager
  sidecars?: SidecarHostManager | undefined
  log?: Log | undefined
}): Promise<DevPluginLoadResult> {
  const scannedDirs = parseDevPluginDirs(opts.rawDirs)
  const manifestDirs = discoverManifestDirs(scannedDirs)
  const loaded: DevPluginLoadItem[] = []
  const errors: DevPluginLoadItem[] = []

  for (const dir of manifestDirs) {
    const manifestPath = join(dir, 'manifest.json')
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new ProtocolError('E_VALIDATION', 'manifest.json must contain a JSON object')
      }
      const raw = parsed as PluginManifest
      if (typeof raw.id === 'string' && raw.id.startsWith('anywhere.')) {
        throw new ProtocolError('E_FORBIDDEN', `dev plugin "${raw.id}" cannot use reserved "anywhere.*" namespace`)
      }
      // Never allow dev-loaded local plugins to spoof official trust tier or builtin distribution.
      const sanitizedManifest: PluginManifest = {
        ...raw,
        ...(raw.distribution && typeof raw.distribution === 'object'
          ? { distribution: { ...raw.distribution, builtin: false } }
          : {}),
      }
      const webAssetsDirRel = sanitizedManifest.runtime?.web?.assetsDir
      let resolvedWebAssetsDir: string | undefined
      if (typeof webAssetsDirRel === 'string' && webAssetsDirRel.trim()) {
        if (webAssetsDirRel.includes('\0') || webAssetsDirRel.includes('\\') || isAbsolute(webAssetsDirRel)) {
          throw new ProtocolError('E_FORBIDDEN', `dev plugin "${sanitizedManifest.id}" assetsDir must be a relative path within plugin root`)
        }
        const candidate = resolve(dir, webAssetsDirRel)
        const realDir = realpathSync(dir)
        const lexicalRel = relative(realDir, candidate)
        if (!lexicalRel || lexicalRel.startsWith('..') || isAbsolute(lexicalRel)) {
          throw new ProtocolError('E_FORBIDDEN', `dev plugin "${sanitizedManifest.id}" assetsDir escapes plugin directory`)
        }
        if (existsSync(candidate)) {
          const realCandidate = realpathSync(candidate)
          const rel = relative(realDir, realCandidate)
          if (!rel || rel.startsWith('..') || isAbsolute(rel) || rel.startsWith('/') || rel.startsWith('\\')) {
            throw new ProtocolError('E_FORBIDDEN', `dev plugin "${sanitizedManifest.id}" assetsDir symlink escapes plugin directory`)
          }
          resolvedWebAssetsDir = realCandidate
        }
      }
      const installed = await opts.plugins.installPlugin({
        manifest: sanitizedManifest,
        trustTier: 'community_local',
        enabled: true,
        ...(resolvedWebAssetsDir ? { webAssetsDir: resolvedWebAssetsDir } : {}),
      })
      if (opts.sidecars && installed.runtimeKind === 'out-of-proc-sidecar') {
        const coreRt = installed.manifest.runtime?.core
        const requestedMode = coreRt?.defaultPlacement ?? 'server-unit'
        // Never silently auto-confirm `community_local` local-device execution; default to `server-unit`
        // unless explicit user confirmation already exists on the placement record.
        const existingPlacement = await opts.sidecars.getPlacement(installed.pluginId)
        const needsLocalConfirm = requestedMode === 'device-pinned' || requestedMode === 'device-workspace'
        const effectivePlacementMode = needsLocalConfirm && !existingPlacement?.localExecConfirmedAt
          ? 'server-unit'
          : requestedMode
        await opts.sidecars.configurePlacement(installed.pluginId, {
          stateScope: coreRt?.stateScope ?? 'hub_singleton',
          placementMode: effectivePlacementMode,
          meta: {
            devDir: dir,
            devMode: true,
            ...(needsLocalConfirm && !existingPlacement?.localExecConfirmedAt
              ? { requestedPlacementMode: requestedMode, awaitingLocalExecConfirmation: true }
              : {}),
          },
        })
      }
      loaded.push({
        dir,
        pluginId: installed.pluginId,
        version: installed.version,
        status: 'loaded',
      })
      opts.log?.info({ pluginId: installed.pluginId, version: installed.version, dir }, 'loaded dev plugin from AA_PLUGIN_DEV_DIRS')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      errors.push({ dir, pluginId: '', version: '', status: 'error', error: msg })
      opts.log?.warn({ dir, err: msg }, 'failed to load dev plugin from AA_PLUGIN_DEV_DIRS')
    }
  }

  return { scannedDirs, loaded, errors }
}
