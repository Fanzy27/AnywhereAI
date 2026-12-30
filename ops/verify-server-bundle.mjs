#!/usr/bin/env node
/**
 * Server bundle pruner and build-time integrity verifier.
 *
 * Prevents shipping a Linux server tarball with:
 * - accidentally pruned cross-platform JS modules (e.g. `@deepseek-ai/dsh-win32-process`,
 *   `@deepseek-ai/dsh-sandbox-windows-acl`) that are statically imported on Linux,
 * - missing hoisted/unlisted peer dependencies (e.g. `@deepseek-ai/dsh-client-store`, `@xmldom/xmldom`,
 *   `@deepseek-ai/libreoffice-kit`),
 * - missing Linux native addons (`@embedded-postgres/linux-<arch>`, `node-addon-require-builtin-linux-<arch>-gnu`,
 *   `@deepseek-ai/node-addon-system-linux-<arch>`, `@img/sharp-linux-<arch>`, `@vscode/ripgrep-linux-<arch>`, `node-pty`),
 * - broken symlinks or leftover wrong-OS native binaries / Windows `.pdb` files.
 */
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const BUILTINS = new Set(builtinModules)

// Matches ONLY platform-specific prebuilt native package suffixes (e.g. `foo-darwin-arm64`,
// `bar-win32-x64-msvc`), NEVER pure-JS packages that mention `win32`/`windows`/`darwin`
// inside their feature name (e.g. `@deepseek-ai/dsh-win32-process`, `@deepseek-ai/dsh-sandbox-windows-acl`).
const WRONG_OS_NATIVE_PKG_RE = /-(darwin|win32|windows)-(x64|arm64|ia32|universal)(?:-(gnu|musl|msvc))?$/i

/**
 * Required Chief + Core runtime packages that MUST resolve inside every Linux server bundle.
 */
export const REQUIRED_SERVER_PACKAGES = Object.freeze([
  '@anywhereai/core',
  '@anywhereai/docs',
  '@anywhereai/protocol',
  '@anywhereai/node',
  '@anywhereai/agents',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh',
  '@deepseek-ai/dsh-app-boot',
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-web-app',
  '@deepseek-ai/dsh-bash-local',
  '@deepseek-ai/dsh-subprocess-local',
  '@deepseek-ai/dsh-sandbox-local',
  '@deepseek-ai/dsh-win32-process',
  '@deepseek-ai/dsh-sandbox-windows-acl',
  '@deepseek-ai/dsh-client-store',
  'immer',
  'zustand',
  '@deepseek-ai/dsh-llm-pi-ai',
  '@deepseek-ai/dsh-mcp-client',
  '@deepseek-ai/dsh-sandbox-policy',
  '@deepseek-ai/dsh-office-to-pdf',
  '@deepseek-ai/libreoffice-kit',
  '@xmldom/xmldom',
  'ds-bot',
  'embedded-postgres',
  'playwright-core',
  'node-pty',
  'ws',
  'yaml',
])

export const REQUIRED_FEATURED_PLUGINS = Object.freeze([
  'community-git-worktree',
  'community-literature',
])

const REQUIRED_FEATURED_PLUGIN_IDS = Object.freeze({
  'community-git-worktree': 'community.git-worktree',
  'community-literature': 'community.literature',
})

// Intentionally omitted desktop-only or try/catch-guarded optional imports inside `packages/` or `node_modules/`.
const ALLOWED_MISSING_STATIC_IMPORTS = new Set([
  // Desktop-only Claude Code SDK (lazy-checked in node/dist/adapters/claude-sdk.js when local CLI runs)
  '@anthropic-ai/claude-agent-sdk',
  // Optional ws native speedups (try/catch-guarded)
  'bufferutil',
  'utf-8-validate',
  // Optional OAR adapters (not used on server Chief)
  '@cursor/sdk',
  '@earendil-works/chord',
  '@earendil-works/pi-durable',
  // Optional browser/office lazy deps
  'playwright',
  'AppKit',
])

function isNonRuntimeSubdir(relPath) {
  const norm = relPath.replace(/\\/g, '/')
  return /(^|\/)(test|tests|__tests__|benchmark|benchmarks|example|examples)(\/|$)/.test(norm)
}

function stripPrebuildsDir(prebuildsDir, keepName) {
  if (!existsSync(prebuildsDir)) return
  for (const ent of readdirSync(prebuildsDir, { withFileTypes: true })) {
    if (ent.name !== keepName) {
      rmSync(join(prebuildsDir, ent.name), { recursive: true, force: true })
    }
  }
}

/**
 * Safely prune non-runtime weight from a staged Linux server `node_modules/` tree.
 * Never deletes pure-JS modules required by Linux runtimes.
 */
export function pruneServerNodeModules(nmDir, targetArch) {
  if (!existsSync(nmDir)) return
  const wrongArch = targetArch === 'arm64' ? 'x64' : 'arm64'
  const wrongLinuxArchPkgRe = new RegExp(`-linux-${wrongArch}(?:-(?:gnu|musl))?$`, 'i')
  const targetPair = `linux-${targetArch}`

  // 1. Remove heavy optional native binary packages (keep `@deepseek-ai/libreoffice-kit` 349 KB JS wrapper
  //    so `@deepseek-ai/dsh-office-to-pdf` never fails with ERR_MODULE_NOT_FOUND at boot).
  const removeHeavyPackages = [
    join(nmDir, '@deepseek-ai', 'libreoffice-kit-wasm'),
    join(nmDir, '@deepseek-ai', 'libreoffice-kit-linux-x64'),
    join(nmDir, '@deepseek-ai', 'libreoffice-kit-linux-arm64'),
    join(nmDir, '@deepseek-ai', 'libreoffice-kit-darwin-arm64'),
    join(nmDir, '@deepseek-ai', 'libreoffice-kit-darwin-x64'),
    join(nmDir, '@deepseek-ai', 'libreoffice-kit-win32-x64'),
    join(nmDir, '@deepseek-ai', 'libreoffice-kit-win32-arm64'),
    join(nmDir, '@trycua'),
  ]
  for (const p of removeHeavyPackages) {
    if (existsSync(p)) rmSync(p, { recursive: true, force: true })
  }

  // 2. Strip cross-OS / wrong-arch prebuilds in known multi-platform native packages.
  stripPrebuildsDir(join(nmDir, 'node-pty', 'prebuilds'), targetPair)
  const piTuiNative = join(nmDir, '@earendil-works', 'pi-tui', 'native')
  if (existsSync(piTuiNative)) {
    stripPrebuildsDir(piTuiNative, 'linux')
    stripPrebuildsDir(join(piTuiNative, 'linux', 'prebuilds'), targetPair)
  }

  // 3. Walk `node_modules` for doc/test/map/pdb files, nested node-pty prebuilds, and strictly matched
  //    wrong-OS/wrong-arch native optional packages ONLY at package boundaries (`node_modules/<pkg>` or `node_modules/@scope/<pkg>`).
  const walk = (dir, depthFromNm, insideScope) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      const full = join(dir, ent.name)
      let st
      try {
        st = lstatSync(full)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) {
        if (!existsSync(full)) rmSync(full, { force: true })
        continue
      }
      if (st.isDirectory()) {
        if (ent.name === 'node_modules') {
          stripPrebuildsDir(join(full, 'node-pty', 'prebuilds'), targetPair)
          walk(full, 0, false)
          continue
        }
        const isPkgBoundary = depthFromNm === 0 && !ent.name.startsWith('@')
          || (depthFromNm === 1 && insideScope)
        if (
          isPkgBoundary &&
          !full.includes('@embedded-postgres') &&
          !full.includes('@anywhereai') &&
          (WRONG_OS_NATIVE_PKG_RE.test(ent.name) || wrongLinuxArchPkgRe.test(ent.name))
        ) {
          rmSync(full, { recursive: true, force: true })
          continue
        }
        if (
          !isPkgBoundary &&
          !full.includes('@embedded-postgres') &&
          !full.includes('@anywhereai') &&
          (
            ent.name === '__tests__' ||
            ent.name === 'tests' ||
            ent.name === 'test' ||
            ent.name === 'docs' ||
            ent.name === 'example' ||
            ent.name === 'examples' ||
            ent.name === '.github'
          )
        ) {
          rmSync(full, { recursive: true, force: true })
          continue
        }
        if (depthFromNm === 0 && ent.name.startsWith('@')) {
          walk(full, 1, true)
        } else {
          walk(full, depthFromNm + 1, false)
        }
      } else if (st.isFile()) {
        const lower = ent.name.toLowerCase()
        if (
          lower.endsWith('.map') ||
          lower.endsWith('.pdb') ||
          lower.endsWith('.d.ts') ||
          lower.endsWith('.d.mts') ||
          lower.endsWith('.d.cts') ||
          lower.endsWith('.tsbuildinfo')
        ) {
          rmSync(full, { force: true })
        }
      }
    }
  }
  walk(nmDir, 0, false)
}

function findNodeAddons(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name)
    if (ent.isFile() && ent.name.endsWith('.node')) out.push(full)
    else if (ent.isDirectory()) findNodeAddons(full, out)
  }
  return out
}

function validateNativeBinary(filePath, targetArch, { requireExec = false } = {}) {
  let fd
  const buf = Buffer.alloc(20)
  let bytesRead = 0
  try {
    fd = openSync(filePath, 'r')
    bytesRead = readSync(fd, buf, 0, 20, 0)
  } catch (err) {
    return `unreadable binary (${err instanceof Error ? err.message : String(err)})`
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch {}
    }
  }
  if (bytesRead >= 4) {
    const u32le = buf.readUInt32LE(0)
    // Reject macOS Mach-O / Universal fat binaries
    if (
      u32le === 0xfeedfacf ||
      u32le === 0xfeedface ||
      u32le === 0xcffaedfe ||
      u32le === 0xcefaedfe ||
      u32le === 0xbebafeca ||
      u32le === 0xcafebabe
    ) {
      return `wrong-OS Mach-O binary (expected Linux ${targetArch} ELF)`
    }
    // Reject Windows PE/MZ binaries
    if (buf[0] === 0x4d && buf[1] === 0x5a) {
      return `wrong-OS Windows PE binary (expected Linux ${targetArch} ELF)`
    }
  }
  // If this is a real ELF binary, enforce target architecture and (for helper executables) +x bit.
  if (bytesRead >= 20 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
    const machine = buf[5] === 2 ? buf.readUInt16BE(18) : buf.readUInt16LE(18)
    const expected = targetArch === 'arm64' ? 183 : 62
    if (machine !== expected) {
      const detected = machine === 62 ? 'x64' : machine === 183 ? 'arm64' : `e_machine=${machine}`
      return `wrong-arch ELF binary (${detected}, expected linux-${targetArch})`
    }
    if (requireExec && process.platform !== 'win32') {
      const mode = statSync(filePath).mode
      if ((mode & 0o111) === 0) {
        return `ELF binary is not executable (mode 0${(mode & 0o777).toString(8)})`
      }
    }
  }
  return null
}

function canResolvePkg(stageRoot, fromDir, pkgName) {
  const root = resolve(stageRoot)
  const rootPrefix = root.endsWith(sep) ? root : root + sep
  let cur = resolve(fromDir)
  if (cur !== root && !cur.startsWith(rootPrefix)) return null
  while (true) {
    const cand = join(cur, 'node_modules', pkgName, 'package.json')
    if (existsSync(cand)) return cand
    if (cur === root) break
    const parent = dirname(cur)
    if (parent === cur || (parent !== root && !parent.startsWith(rootPrefix))) break
    cur = parent
  }
  return null
}

function barePkgName(spec) {
  if (!spec || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('node:') || spec.startsWith('data:') || spec.startsWith('http')) {
    return null
  }
  if (BUILTINS.has(spec) || BUILTINS.has(spec.split('/')[0])) return null
  if (!/^(@[a-z0-9._-]+\/[a-z0-9._-]+|[a-z0-9._-]+)(?:\/|$)/i.test(spec)) return null
  const parts = spec.split('/')
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}

/**
 * Exhaustively verify a staged Linux server bundle directory before packaging it into a tarball.
 * Returns `{ ok: true, stats }` or throws an Error listing every single failure.
 */
export function verifyServerBundleIntegrity(stageDir, targetArch) {
  const root = resolve(stageDir)
  const nmDir = join(root, 'node_modules')
  const errors = []

  if (!existsSync(nmDir)) {
    throw new Error(`Server bundle verification failed: missing node_modules at ${nmDir}`)
  }

  // 1. Check required packages exist
  for (const pkgName of REQUIRED_SERVER_PACKAGES) {
    if (!canResolvePkg(root, root, pkgName)) {
      errors.push(`missing required package: ${pkgName}`)
    }
  }

  // 1b. Check bundled flagship community showcase plugins exist & are structurally valid so Marketplace Discover ships them offline
  const hasHtmlAsset = (dir) => {
    if (!existsSync(dir) || !lstatSync(dir).isDirectory()) return false
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name)
      if (ent.isFile() && ent.name.toLowerCase().endsWith('.html')) return true
      if (ent.isDirectory() && hasHtmlAsset(full)) return true
    }
    return false
  }
  const scanPluginSymlinks = (dir) => {
    if (!existsSync(dir)) return
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name)
      if (ent.isSymbolicLink()) {
        errors.push(`forbidden symlink inside bundled featured plugin: ${relative(root, full)}`)
      } else if (ent.isDirectory()) {
        scanPluginSymlinks(full)
      }
    }
  }
  for (const pluginName of REQUIRED_FEATURED_PLUGINS) {
    const pDir = join(root, 'plugins', pluginName)
    if (!existsSync(pDir) || lstatSync(pDir).isSymbolicLink() || !lstatSync(pDir).isDirectory()) {
      errors.push(`missing bundled featured plugin directory: plugins/${pluginName}`)
      continue
    }
    scanPluginSymlinks(pDir)
    const mPath = join(pDir, 'manifest.json')
    if (!existsSync(mPath) || lstatSync(mPath).isSymbolicLink() || !lstatSync(mPath).isFile()) {
      errors.push(`missing bundled featured plugin asset: plugins/${pluginName}/manifest.json`)
    } else {
      try {
        const parsed = JSON.parse(readFileSync(mPath, 'utf8'))
        const expectedId = REQUIRED_FEATURED_PLUGIN_IDS[pluginName]
        if (expectedId && parsed?.id !== expectedId) {
          errors.push(`bundled featured plugin manifest id mismatch in plugins/${pluginName}/manifest.json (expected ${expectedId}, got ${String(parsed?.id)})`)
        }
      } catch {
        errors.push(`invalid JSON in bundled featured plugin manifest: plugins/${pluginName}/manifest.json`)
      }
    }
    const sPath = join(pDir, 'sidecar.mjs')
    if (!existsSync(sPath) || lstatSync(sPath).isSymbolicLink() || !lstatSync(sPath).isFile() || statSync(sPath).size === 0) {
      errors.push(`missing or empty bundled featured plugin asset: plugins/${pluginName}/sidecar.mjs`)
    }
    const wPath = join(pDir, 'web-dist')
    if (!existsSync(wPath) || lstatSync(wPath).isSymbolicLink() || !hasHtmlAsset(wPath)) {
      errors.push(`missing or empty bundled featured plugin web-dist HTML assets: plugins/${pluginName}/web-dist`)
    }
  }

  // 2. Check required Linux native binaries/addons (presence, OS/arch ELF match, and +x bit)
  const checkBinary = (filePath, label, opts = {}) => {
    const issue = validateNativeBinary(filePath, targetArch, opts)
    if (issue) errors.push(`invalid ${label} (${relative(root, filePath)}): ${issue}`)
  }

  const pgBin = join(nmDir, '@embedded-postgres', `linux-${targetArch}`, 'native', 'bin', 'postgres')
  if (!existsSync(pgBin)) {
    errors.push(`missing embedded-postgres binary for linux-${targetArch}: ${relative(root, pgBin)}`)
  } else {
    checkBinary(pgBin, 'embedded-postgres binary', { requireExec: true })
  }
  const requireBuiltinNative = join(nmDir, `node-addon-require-builtin-linux-${targetArch}-gnu`)
  if (existsSync(join(nmDir, 'node-addon-require-builtin'))) {
    const addons = findNodeAddons(requireBuiltinNative)
    if (addons.length === 0) {
      errors.push(`missing Chief native addon: ${relative(root, requireBuiltinNative)} (*.node)`)
    } else {
      for (const a of addons) checkBinary(a, 'Chief native addon')
    }
  }
  const sysNative = join(nmDir, '@deepseek-ai', `node-addon-system-linux-${targetArch}`)
  if (existsSync(join(nmDir, '@deepseek-ai', 'node-addon-system'))) {
    const addons = findNodeAddons(sysNative)
    if (addons.length === 0) {
      errors.push(`missing @deepseek-ai/node-addon-system native addon: ${relative(root, sysNative)} (*.node)`)
    } else {
      for (const a of addons) checkBinary(a, '@deepseek-ai/node-addon-system native addon')
    }
    const landlockBin = join(sysNative, 'bin', 'landlock-run')
    if (!existsSync(landlockBin)) {
      errors.push(`missing landlock-run helper binary: ${relative(root, landlockBin)}`)
    } else {
      checkBinary(landlockBin, 'landlock-run helper binary', { requireExec: true })
    }
  }
  const sharpNative = join(nmDir, '@img', `sharp-linux-${targetArch}`)
  if (existsSync(join(nmDir, 'sharp'))) {
    const addons = findNodeAddons(sharpNative)
    if (addons.length === 0) {
      errors.push(`missing sharp native addon: ${relative(root, sharpNative)} (*.node)`)
    } else {
      for (const a of addons) checkBinary(a, 'sharp native addon')
    }
  }
  const rgBin = join(nmDir, '@vscode', `ripgrep-linux-${targetArch}`, 'bin', 'rg')
  if (existsSync(join(nmDir, '@vscode', 'ripgrep'))) {
    if (!existsSync(rgBin)) {
      errors.push(`missing ripgrep binary: ${relative(root, rgBin)}`)
    } else {
      checkBinary(rgBin, 'ripgrep binary', { requireExec: true })
    }
  }
  const ptyNode = join(nmDir, 'node-pty', 'prebuilds', `linux-${targetArch}`, 'pty.node')
  if (existsSync(join(nmDir, 'node-pty'))) {
    if (!existsSync(ptyNode)) {
      errors.push(`missing node-pty native addon: ${relative(root, ptyNode)}`)
    } else {
      checkBinary(ptyNode, 'node-pty native addon')
    }
    const spawnHelper = join(nmDir, 'node-pty', 'prebuilds', `linux-${targetArch}`, 'spawn-helper')
    if (existsSync(spawnHelper)) {
      checkBinary(spawnHelper, 'node-pty spawn-helper', { requireExec: true })
    }
  }

  // 3. Walk all package.json files & check every direct dependency + dangling symlinks (including .bin)
  let pkgCount = 0
  let danglingSymlinks = 0
  const missingDeps = new Map()

  const walkTree = (dir, inBin = false) => {
    if (!existsSync(dir)) return
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name)
      const rel = relative(root, full)
      let st
      try {
        st = lstatSync(full)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) {
        if (!existsSync(full)) {
          danglingSymlinks++
          errors.push(`dangling symlink: ${rel}`)
        }
        continue
      }
      if (st.isDirectory()) {
        walkTree(full, inBin || ent.name === '.bin')
      } else if (!inBin && st.isFile() && ent.name === 'package.json') {
        if (isNonRuntimeSubdir(rel)) continue
        let pkg
        try {
          pkg = JSON.parse(readFileSync(full, 'utf8'))
        } catch {
          continue
        }
        if (!pkg.name) continue
        pkgCount++
        const pkgDir = dirname(full)
        for (const dep of Object.keys(pkg.dependencies || {})) {
          if (!canResolvePkg(root, pkgDir, dep)) {
            if (!missingDeps.has(dep)) missingDeps.set(dep, new Set())
            missingDeps.get(dep).add(pkg.name)
          }
        }
      }
    }
  }
  walkTree(nmDir)
  walkTree(join(root, 'packages'))

  for (const [dep, parents] of [...missingDeps.entries()].sort()) {
    errors.push(`missing direct dependency ${dep} (required by: ${[...parents].slice(0, 5).join(', ')})`)
  }

  // 4. Static ESM/CJS import audit across `packages/*`, `@deepseek-ai/*`, and `ds-bot` (supports minified ESM)
  const staticRe = /(?:^|[;\n])\s*(?:import(?:\s+[^"';()]*?\bfrom\s*|\s*(?:\*[^"';()]*?\bfrom\s*|\{[^"';()]*?\}\s*from\s*)|\s*)|export(?:\s*\*[^"';()]*?\bfrom\s*|\s*\{[^"';()]*?\}\s*from\s*))["']([^"'\n]+)["']|(?<![.\w$])require\(\s*["']([^"'\n]+)["']\s*\)/gm
  const missingStatic = new Map()
  let scannedJsFiles = 0

  const scanJsDir = (dir) => {
    if (!existsSync(dir)) return
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name)
      const rel = relative(root, full)
      if (ent.isDirectory()) {
        if (ent.name === 'node_modules' || ent.name === 'devtools' || isNonRuntimeSubdir(rel)) continue
        scanJsDir(full)
      } else if (ent.isFile() && /\.(m?js|cjs)$/.test(ent.name)) {
        if (/^client(\..+)?\.js$/.test(ent.name)) continue
        scannedJsFiles++
        const txt = readFileSync(full, 'utf8')
        staticRe.lastIndex = 0
        let m
        while ((m = staticRe.exec(txt)) !== null) {
          const pkgName = barePkgName(m[1] || m[2])
          if (!pkgName || ALLOWED_MISSING_STATIC_IMPORTS.has(pkgName)) continue
          if (!canResolvePkg(root, dirname(full), pkgName)) {
            if (!missingStatic.has(pkgName)) missingStatic.set(pkgName, new Set())
            missingStatic.get(pkgName).add(rel)
          }
        }
      }
    }
  }

  for (const sub of ['core/dist', 'docs/dist', 'protocol/dist', 'node/dist', 'agents/dist', 'agents/runtime']) {
    scanJsDir(join(root, 'packages', sub))
  }
  scanJsDir(join(nmDir, '@deepseek-ai'))
  scanJsDir(join(nmDir, 'ds-bot'))

  for (const [pkgName, files] of [...missingStatic.entries()].sort()) {
    errors.push(`unresolved static import ${pkgName} (in: ${[...files].slice(0, 5).join(', ')})`)
  }

  // 5. Verify Cordis bundle patches in dsh-base / dsh-web-app / ds-bot / packages/agents reference resolvable packages
  const cordisPatchTargets = [
    { label: '@deepseek-ai/dsh-base', dir: join(nmDir, '@deepseek-ai/dsh-base') },
    { label: '@deepseek-ai/dsh-web-app', dir: join(nmDir, '@deepseek-ai/dsh-web-app') },
    { label: 'ds-bot', dir: join(nmDir, 'ds-bot') },
    { label: 'packages/agents', dir: join(root, 'packages', 'agents') },
  ]
  for (const { label, dir: bdir } of cordisPatchTargets) {
    const patchPath = join(bdir, 'cordis.patch.yml')
    if (!existsSync(patchPath)) continue
    const lines = readFileSync(patchPath, 'utf8').split('\n')
    for (const line of lines) {
      const m = /^\s*(?:-\s*)?name:\s*["']?(@(?:deepseek-ai|anywhereai)\/[a-z0-9._-]+|ds-bot)["']?/i.exec(line)
      if (!m) continue
      const pkgName = m[1]
      if (!canResolvePkg(root, bdir, pkgName)) {
        errors.push(`missing Cordis bundle plugin ${pkgName} (declared in ${label}/cordis.patch.yml)`)
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(`Server bundle integrity verification failed (${errors.length} issue(s)):\n  - ${errors.join('\n  - ')}`)
  }

  return { ok: true, stats: { pkgCount, scannedJsFiles, danglingSymlinks } }
}

// CLI entrypoint for standalone checks
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const targetDir = process.argv[2]
  const archIdx = process.argv.indexOf('--arch')
  const arch = archIdx >= 0 ? (process.argv[archIdx + 1] || '') : (process.arch === 'arm64' ? 'arm64' : 'x64')
  if (!targetDir || !['x64', 'arm64'].includes(arch)) {
    console.error('Usage: node ops/verify-server-bundle.mjs <bundle-dir> [--arch x64|arm64]')
    process.exit(2)
  }
  const result = verifyServerBundleIntegrity(targetDir, arch)
  console.log(JSON.stringify(result))
}
