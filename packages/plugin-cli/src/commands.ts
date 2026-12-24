/**
 * Core command implementations for `@anywhereai/plugin-cli`:
 *   1. `init`     — Scaffold a new plugin project via `@anywhereai/create-plugin`
 *   2. `validate` — Validate manifest, SemVer version, permissions, 64-char wire names, SDUI/v1, and safe asset/arg paths
 *   3. `pack`     — Deterministic `.aaplug` packaging with SHA-256 summary & safe output path confinement
 *   4. `dev`      — Validate & print shell-escaped `AA_PLUGIN_DEV_DIRS` config or trigger live `/api/v1/plugins/dev/reload`
 *   5. `sign`     — Ed25519 keygen, signing, and verification (1:1 parity with Core `registry.ts`)
 */
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { ProtocolError } from '@anywhereai/protocol'
import { validatePluginManifest, type PluginManifest } from '@anywhereai/plugin-sdk'
const STRICT_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
import { scaffoldPlugin, type ScaffoldPluginOptions, type ScaffoldPluginResult } from '@anywhereai/create-plugin'
import { packDeterministicArchive, type PackResult } from './archive.ts'
import { generateEd25519KeypairToDir, signArtifactFile, verifyArtifactSignature } from './crypto.ts'

export interface ValidatePluginDirResult {
  ok: true
  dir: string
  pluginId: string
  slug: string
  version: string
  pluginApiVersion: string
  wireToolNames: string[]
  warnings: string[]
  manifest: PluginManifest
}

export interface DevPluginResult {
  ok: true
  dir: string
  pluginId: string
  version: string
  envLine: string
  reloaded?: unknown
}

function shellSingleQuote(raw: string): string {
  return `'${raw.replace(/'/g, `'\\''`)}'`
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '')
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h.endsWith('.localhost')
}

function assertSafeRelativePathInside(rootDir: string, relPath: string, label: string): void {
  if (!relPath || relPath.includes('\0') || relPath.includes('\\') || isAbsolute(relPath)) {
    throw new ProtocolError('E_FORBIDDEN', `${label} must be a relative path inside plugin directory ("${relPath}")`)
  }
  const realRoot = realpathSync(rootDir)
  const candidate = resolve(realRoot, relPath)
  const lexRel = relative(realRoot, candidate)
  if (!lexRel || lexRel.startsWith('..') || lexRel.includes(`..${sep}`) || isAbsolute(lexRel)) {
    throw new ProtocolError('E_FORBIDDEN', `${label} escapes plugin root ("${relPath}")`)
  }
  try {
    const lst = lstatSync(candidate)
    if (lst.isSymbolicLink()) {
      throw new ProtocolError('E_FORBIDDEN', `${label} must not be a symlink ("${relPath}")`)
    }
    const realCand = realpathSync(candidate)
    const realRel = relative(realRoot, realCand)
    if (!realRel || realRel.startsWith('..') || realRel.includes(`..${sep}`) || isAbsolute(realRel)) {
      throw new ProtocolError('E_FORBIDDEN', `${label} symlink target escapes plugin root ("${relPath}")`)
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return
    throw err
  }
}

export function initPlugin(opts: ScaffoldPluginOptions): ScaffoldPluginResult {
  return scaffoldPlugin(opts)
}

export function validatePluginDir(pluginDir: string): ValidatePluginDirResult {
  const dir = realpathSync(resolve(pluginDir))
  const manifestPath = join(dir, 'manifest.json')
  if (!existsSync(manifestPath)) {
    throw new ProtocolError('E_NOT_FOUND', `manifest.json not found in ${dir}`)
  }
  if (lstatSync(manifestPath).isSymbolicLink()) {
    throw new ProtocolError('E_FORBIDDEN', 'manifest.json must not be a symlink')
  }
  let manifest: PluginManifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as PluginManifest
  } catch (err) {
    throw new ProtocolError('E_VALIDATION', `invalid manifest.json: ${err instanceof Error ? err.message : String(err)}`)
  }
  const checked = validatePluginManifest(manifest, { trustTier: 'community_local' })
  const warnings: string[] = []

  // Validate declared relative asset/sdui/sidecar paths stay strictly inside plugin root
  if (manifest.runtime?.web?.assetsDir) {
    assertSafeRelativePathInside(dir, manifest.runtime.web.assetsDir, 'runtime.web.assetsDir')
    if (!existsSync(resolve(dir, manifest.runtime.web.assetsDir))) {
      warnings.push(`runtime.web.assetsDir "${manifest.runtime.web.assetsDir}" does not exist yet`)
    }
  }
  if (manifest.runtime?.web?.sduiFile) {
    assertSafeRelativePathInside(dir, manifest.runtime.web.sduiFile, 'runtime.web.sduiFile')
  }
  if (typeof manifest.runtime?.core?.command === 'string') {
    const cmd = manifest.runtime.core.command
    if (!cmd.trim() || /[\x00-\x1f\x7f]/.test(cmd) || cmd.includes('..')) {
      throw new ProtocolError('E_FORBIDDEN', `unsafe runtime.core.command "${cmd}"`)
    }
  }
  for (const arg of manifest.runtime?.core?.args ?? []) {
    if (typeof arg !== 'string') continue
    if (isAbsolute(arg) || /^[A-Za-z]:[\\/]/.test(arg) || arg.startsWith('./') || arg.startsWith('../') || arg.includes('..') || arg.includes('\\')) {
      assertSafeRelativePathInside(dir, arg, 'runtime.core.args')
      if (arg.startsWith('./') && !existsSync(resolve(dir, arg))) {
        warnings.push(`runtime.core.args entrypoint "${arg}" does not exist yet (run "npm run build" before packing)`)
      }
    }
  }
  if (manifest.pluginApiVersion !== '1.0') {
    warnings.push(`manifest targets pluginApiVersion "${manifest.pluginApiVersion}" instead of frozen "1.0"`)
  }

  return {
    ok: true,
    dir,
    pluginId: manifest.id,
    slug: manifest.slug,
    version: manifest.version,
    pluginApiVersion: manifest.pluginApiVersion,
    wireToolNames: checked.wireToolNames,
    warnings,
    manifest,
  }
}

export function packPluginDir(
  pluginDir: string,
  opts: { outPath?: string | undefined; sumsPath?: string | undefined } = {},
): PackResult & { pluginId: string; version: string } {
  const validated = validatePluginDir(pluginDir)
  if (!STRICT_SEMVER_RE.test(validated.version) || validated.version.includes('/') || validated.version.includes('\\') || validated.version.includes('..')) {
    throw new ProtocolError('E_VALIDATION', `invalid plugin version for archive output: "${validated.version}"`)
  }
  const distRoot = resolve(validated.dir, 'dist')
  const defaultOut = resolve(distRoot, `${validated.slug}-${validated.version}.aaplug`)
  const defaultRel = relative(distRoot, defaultOut)
  if (!defaultRel || defaultRel.startsWith('..') || defaultRel.includes(sep) || isAbsolute(defaultRel)) {
    throw new ProtocolError('E_FORBIDDEN', `derived archive filename escaped dist/ directory`)
  }
  const outPath = opts.outPath ? resolve(opts.outPath) : defaultOut
  const packed = packDeterministicArchive(validated.dir, outPath, {
    sumsPath: opts.sumsPath,
  })
  return {
    ...packed,
    pluginId: validated.pluginId,
    version: validated.version,
  }
}

export async function devPluginDir(
  pluginDir: string,
  opts: { hubUrl?: string | undefined; token?: string | undefined; reload?: boolean | undefined; fetchFn?: typeof fetch | undefined } = {},
): Promise<DevPluginResult> {
  const validated = validatePluginDir(pluginDir)
  const envLine = `export AA_PLUGIN_DEV_DIRS=${shellSingleQuote(validated.dir)}`
  let reloaded: unknown
  if (opts.reload) {
    const rawHubUrl = (opts.hubUrl ?? process.env['AA_HUB_URL'] ?? '').trim()
    const token = (opts.token ?? process.env['AA_HUB_TOKEN'] ?? '').trim()
    if (!rawHubUrl || !token) {
      throw new ProtocolError('E_VALIDATION', 'dev --reload requires --hub <url> (or AA_HUB_URL) and --token <bearerToken> (or AA_HUB_TOKEN)')
    }
    let parsedUrl: URL
    try {
      parsedUrl = new URL(rawHubUrl)
    } catch {
      throw new ProtocolError('E_VALIDATION', `invalid hub URL "${rawHubUrl}"`)
    }
    if (parsedUrl.username || parsedUrl.password) {
      throw new ProtocolError('E_FORBIDDEN', 'hub URL must not contain embedded credentials')
    }
    if (parsedUrl.protocol !== 'https:' && !(parsedUrl.protocol === 'http:' && isLoopbackHost(parsedUrl.hostname))) {
      throw new ProtocolError('E_FORBIDDEN', 'dev --reload requires https:// for non-loopback hub URLs to protect bearer tokens')
    }
    const base = `${parsedUrl.origin}${parsedUrl.pathname.replace(/\/+$/, '')}`
    const f = opts.fetchFn ?? fetch
    const res = await f(`${base}/api/v1/plugins/dev/reload`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ dirs: validated.dir }),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
    const text = await res.text()
    if (!res.ok) {
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `dev reload failed (HTTP ${res.status}): ${text.slice(0, 500)}`)
    }
    if (text) {
      try {
        reloaded = JSON.parse(text)
      } catch {
        throw new ProtocolError('E_VALIDATION', `dev reload returned non-JSON response: ${text.slice(0, 200)}`)
      }
    } else {
      reloaded = { ok: true }
    }
  }
  return {
    ok: true,
    dir: validated.dir,
    pluginId: validated.pluginId,
    version: validated.version,
    envLine,
    ...(reloaded !== undefined ? { reloaded } : {}),
  }
}

export { generateEd25519KeypairToDir, signArtifactFile, verifyArtifactSignature }
