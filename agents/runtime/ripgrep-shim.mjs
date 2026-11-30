/**
 * Runtime ripgrep resilience for DSH hosts (`host.mjs` and `ordinary-host.mjs`).
 *
 * `@deepseek-ai/dsh-tool-fs-search` resolves `@vscode/ripgrep` lazily on the first `glob` / `grep` call.
 * When a Chief runtime payload was prepared on one platform (e.g. macOS darwin-arm64) and extracted on a
 * Linux server without `@vscode/ripgrep-linux-<arch>`, importing `@vscode/ripgrep` rejects and permanently
 * breaks `glob` and `grep` with `glob could not start its search command (ripgrep launch failed)`.
 *
 * Resolution ladder (zero upstream DSH patches):
 *   1) Packaged `@vscode/ripgrep` binary exists & is executable -> no-op (use native packaged ripgrep).
 *   2) System `rg` executable found on PATH or standard install paths -> redirect `@vscode/ripgrep` via
 *      Node 24 `module.registerHooks` to export `{ rgPath: systemRgPath }`.
 *   3) No `rg` binary anywhere -> redirect `@vscode/ripgrep` to a sentinel path and wrap
 *      `ctx.subprocess.spawn` so that exact sentinel runs our pure-Node `rg-fallback.mjs` with `process.execPath`.
 */
import { accessSync, constants, statSync } from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const NODE_RG_FALLBACK_SENTINEL = '__anywhere_node_rg_fallback__'
export const RG_FALLBACK_SCRIPT = fileURLToPath(new URL('./rg-fallback.mjs', import.meta.url))

function isExecutableFile(candidate) {
  if (typeof candidate !== 'string' || candidate.trim() === '') return false
  try {
    if (!statSync(candidate).isFile()) return false
    accessSync(candidate, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Check whether `@vscode/ripgrep` resolves to an existing executable `rg` binary for this platform/arch. */
export function resolvePackagedRipgrep({ anchorPath, platform = process.platform, arch = process.arch } = {}) {
  const binaryName = platform === 'win32' ? 'rg.exe' : 'rg'
  const platformPkg = `@vscode/ripgrep-${platform}-${arch}`
  const bases = []
  if (typeof anchorPath === 'string' && anchorPath.trim() !== '') bases.push(anchorPath)
  bases.push(import.meta.url)

  for (const base of bases) {
    try {
      const req = createRequire(base)
      const resolved = req.resolve(`${platformPkg}/bin/${binaryName}`)
      const unpacked = process.versions.electron === undefined
        ? resolved
        : resolved.replace(/\.asar(?=[\\/])/u, '.asar.unpacked')
      if (isExecutableFile(unpacked)) return unpacked
    } catch {
      // Try next anchor or fall through to system/node fallback.
    }
  }
  return undefined
}

/** Search PATH and standard system directories for an executable `rg` binary. */
export function findSystemRipgrep({ env = process.env, platform = process.platform } = {}) {
  const binName = platform === 'win32' ? 'rg.exe' : 'rg'
  const candidates = []
  const pathVal = env.PATH || env.Path || ''
  for (const dir of pathVal.split(delimiter)) {
    if (dir && dir.trim() !== '') candidates.push(join(dir, binName))
  }
  if (platform !== 'win32') {
    candidates.push('/usr/bin/rg', '/usr/local/bin/rg', '/opt/homebrew/bin/rg')
    const home = env.HOME
    if (home) {
      candidates.push(join(home, '.cargo', 'bin', 'rg'), join(home, '.local', 'bin', 'rg'))
    }
  }
  const seen = new Set()
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue
    seen.add(candidate)
    if (isExecutableFile(candidate)) return candidate
  }
  return undefined
}

const VIRTUAL_RIPGREP_URL = 'anywhere-virtual:@vscode/ripgrep'
let activeOverrideRgPath
let hooksRegistered = false

function installModuleHook(overridePath) {
  activeOverrideRgPath = overridePath
  if (hooksRegistered || typeof registerHooks !== 'function') return
  hooksRegistered = true
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '@vscode/ripgrep' && activeOverrideRgPath !== undefined) {
        return { shortCircuit: true, url: VIRTUAL_RIPGREP_URL, format: 'module' }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === VIRTUAL_RIPGREP_URL && activeOverrideRgPath !== undefined) {
        return {
          shortCircuit: true,
          format: 'module',
          source: `export const rgPath = ${JSON.stringify(activeOverrideRgPath)};\nexport default { rgPath };\n`,
        }
      }
      return nextLoad(url, context)
    },
  })
}

/**
 * Ensure `@vscode/ripgrep` can resolve before DSH boots.
 * Returns `{ mode: 'packaged' | 'system' | 'node-fallback', rgPath }`.
 */
export function ensureRipgrepSupport({
  anchorPath,
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  forceFallback = false,
  disableSystemRg = false,
} = {}) {
  if (!forceFallback) {
    const packaged = resolvePackagedRipgrep({ anchorPath, platform, arch })
    if (packaged) {
      activeOverrideRgPath = undefined
      return { mode: 'packaged', rgPath: packaged }
    }
    if (!disableSystemRg) {
      const systemRg = findSystemRipgrep({ env, platform })
      if (systemRg) {
        installModuleHook(systemRg)
        return { mode: 'system', rgPath: systemRg }
      }
    }
  }
  installModuleHook(NODE_RG_FALLBACK_SENTINEL)
  return { mode: 'node-fallback', rgPath: NODE_RG_FALLBACK_SENTINEL }
}

/**
 * Rewrite `ctx.subprocess.spawn` calls targeting `NODE_RG_FALLBACK_SENTINEL` so they execute our pure-Node
 * `rg-fallback.mjs` through the live Node 24 runtime (`process.execPath`).
 */
export function attachRipgrepSubprocessFallback(ctx, status, { execPath = process.execPath, scriptPath = RG_FALLBACK_SCRIPT } = {}) {
  if (!status || status.mode !== 'node-fallback') return false
  const subprocess = typeof ctx?.get === 'function' ? ctx.get('subprocess') : ctx?.subprocess
  if (!subprocess || typeof subprocess.spawn !== 'function') return false
  if (subprocess.__aaRgFallbackWrapped === true) return true
  const originalSpawn = subprocess.spawn.bind(subprocess)
  subprocess.spawn = (spec) => {
    if (spec && Array.isArray(spec.argv) && spec.argv[0] === NODE_RG_FALLBACK_SENTINEL) {
      const nextEnv = process.versions.electron !== undefined
        ? { ...(spec.env ?? {}), ELECTRON_RUN_AS_NODE: '1' }
        : spec.env
      return originalSpawn({
        ...spec,
        argv: [execPath, scriptPath, ...spec.argv.slice(1)],
        ...(nextEnv !== undefined ? { env: nextEnv } : {}),
      })
    }
    return originalSpawn(spec)
  }
  subprocess.__aaRgFallbackWrapped = true
  return true
}
