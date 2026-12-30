#!/usr/bin/env node
/**
 * Packaging & Workspace Manifest Consistency Guard (`0.2.0` Phase 1, design-final.md §5.4 / §8).
 *
 * Ensures that adding or updating any `@anywhereai/*` workspace package (including future
 * `@anywhereai/plugin-sdk`) keeps ALL 6 independent packaging manifests, staging scripts,
 * lockfiles, and verifiers in strict lockstep:
 *
 *   1. `desktop/runtime-package.json` (+ `desktop/runtime-package-lock.json`)
 *   2. `desktop/scripts/runtime.mjs` (`WORKSPACE_PACKAGES`)
 *   3. `ops/server-runtime-package.json`
 *   4. `ops/build-server-bundle.mjs` (`requiredBuilds`)
 *   5. `ops/runtime-package.json` (+ `ops/runtime-package-lock.json`)
 *   6. `ops/build-release.mjs` (Core-only release package list)
 *
 * Plus verifier sync checks (`desktop/scripts/check-runtime.cjs`, `desktop/scripts/verify-package.mjs`,
 * `ops/verify-server-bundle.mjs`) and semver version alignment across all workspace & app manifests.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(fileURLToPath(new URL('../', import.meta.url)))
const violations = []

function fail(category, file, detail) {
  violations.push({ category, file: relative(REPO_ROOT, file), detail })
}

function readJson(relPath) {
  const full = join(REPO_ROOT, relPath)
  if (!existsSync(full)) {
    fail('missing-file', full, `Required manifest file is missing: ${relPath}`)
    return null
  }
  try {
    return JSON.parse(readFileSync(full, 'utf8'))
  } catch (err) {
    fail('invalid-json', full, `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`)
    return null
  }
}

function readText(relPath) {
  const full = join(REPO_ROOT, relPath)
  if (!existsSync(full)) {
    fail('missing-file', full, `Required packaging script is missing: ${relPath}`)
    return ''
  }
  return readFileSync(full, 'utf8')
}

// 1. Discover workspace packages from root package.json + standalone `agents/`
const rootPkg = readJson('package.json')
if (!rootPkg) process.exit(1)

const rootVersion = rootPkg.version
const discovered = new Map() // pkgName -> { name, shortName, relDir, version, deps }

function registerPkg(relDir) {
  const pkgPath = join(relDir, 'package.json')
  const json = readJson(pkgPath)
  if (!json || typeof json.name !== 'string') return
  const shortName = json.name.startsWith('@anywhereai/') ? json.name.slice('@anywhereai/'.length) : json.name
  discovered.set(json.name, {
    name: json.name,
    shortName,
    relDir: relDir.split('\\').join('/'),
    version: json.version,
    deps: { ...(json.dependencies ?? {}) },
  })
}

for (const wsPattern of rootPkg.workspaces ?? []) {
  if (wsPattern.endsWith('/*')) {
    const parent = wsPattern.slice(0, -2)
    const fullParent = join(REPO_ROOT, parent)
    if (!existsSync(fullParent)) continue
    for (const entry of readdirSync(fullParent)) {
      const candidate = join(fullParent, entry)
      if (statSync(candidate).isDirectory() && existsSync(join(candidate, 'package.json'))) {
        registerPkg(join(parent, entry))
      }
    }
  } else if (existsSync(join(REPO_ROOT, wsPattern, 'package.json'))) {
    registerPkg(wsPattern)
  }
}
if (existsSync(join(REPO_ROOT, 'agents/package.json'))) {
  registerPkg('agents')
}

// Compute transitive `@anywhereai/*` runtime closures
function transitiveClosure(roots) {
  const seen = new Set()
  const queue = [...roots]
  while (queue.length > 0) {
    const cur = queue.shift()
    if (seen.has(cur)) continue
    const pkg = discovered.get(cur)
    if (!pkg) {
      fail('unresolved-dep', join(REPO_ROOT, 'package.json'), `Transitive runtime package "${cur}" not found in workspace`)
      continue
    }
    seen.add(cur)
    for (const depName of Object.keys(pkg.deps)) {
      if (depName.startsWith('@anywhereai/')) queue.push(depName)
    }
  }
  return [...seen].sort()
}

const fullRuntimeClosure = transitiveClosure(['@anywhereai/core', '@anywhereai/node', '@anywhereai/agents'])
const coreOnlyClosure = transitiveClosure(['@anywhereai/core'])

// 2. Version alignment across all workspace & packaging manifests
// Note: `@anywhereai/plugin-sdk` is independently frozen at `1.0.0` (0.2.0 Phase 4 SDK v1.0.0 freeze).
const FROZEN_PLUGIN_SDK_VERSION = '1.0.0'
const VERSION_ALIGNED_MANIFESTS = [
  'package.json',
  ...([...discovered.values()].map((p) => `${p.relDir}/package.json`)),
  'web/package.json',
  'desktop/package.json',
  'mobile/package.json',
  'desktop/runtime-package.json',
  'ops/server-runtime-package.json',
  'ops/runtime-package.json',
]

for (const rel of new Set(VERSION_ALIGNED_MANIFESTS)) {
  const json = readJson(rel)
  if (!json) continue
  const expectedVer = json.name === '@anywhereai/plugin-sdk' ? FROZEN_PLUGIN_SDK_VERSION : rootVersion
  if (json.version !== expectedVer) {
    fail('version-drift', join(REPO_ROOT, rel), `Expected version "${expectedVer}", found "${json.version}"`)
  }
  for (const depField of ['dependencies', 'devDependencies', 'peerDependencies']) {
    for (const [dep, ver] of Object.entries(json[depField] ?? {})) {
      if (!dep.startsWith('@anywhereai/')) continue
      const expectedDepVer = dep === '@anywhereai/plugin-sdk' ? FROZEN_PLUGIN_SDK_VERSION : rootVersion
      if (typeof ver === 'string' && !ver.startsWith('file:') && ver !== expectedDepVer && ver !== `^${expectedDepVer}`) {
        fail('dep-version-drift', join(REPO_ROOT, rel), `${depField}.${dep} version "${ver}" diverges from expected "${expectedDepVer}"`)
      }
    }
  }
}

// 2b. Validate root `package-lock.json` contains every npm workspace package in lockstep (prevents `npm ci` EUSAGE)
const rootLock = readJson('package-lock.json')
if (rootLock && rootLock.packages && typeof rootLock.packages === 'object') {
  const pkgs = rootLock.packages
  if (rootLock.version !== rootVersion) {
    fail('root-lockfile', join(REPO_ROOT, 'package-lock.json'), `Root lockfile top-level version "${rootLock.version}" diverges from "${rootVersion}"`)
  }
  for (const info of discovered.values()) {
    // `agents` is standalone (not in root `workspaces`)
    if (info.relDir === 'agents') continue
    const wsEntry = pkgs[info.relDir]
    if (!wsEntry) {
      fail('root-lockfile', join(REPO_ROOT, 'package-lock.json'), `Root package-lock.json is missing workspace entry "${info.relDir}" (${info.name}@${info.version})`)
    } else {
      if (wsEntry.version !== info.version) {
        fail('root-lockfile', join(REPO_ROOT, 'package-lock.json'), `Root lockfile "${info.relDir}" version "${wsEntry.version}" diverges from "${info.version}"`)
      }
      for (const [dep, ver] of Object.entries(info.deps)) {
        if (!dep.startsWith('@anywhereai/')) continue
        if (wsEntry.dependencies?.[dep] !== ver) {
          fail('root-lockfile', join(REPO_ROOT, 'package-lock.json'), `Root lockfile "${info.relDir}" dependency ${dep}="${wsEntry.dependencies?.[dep] ?? '(missing)'}" diverges from "${ver}"`)
        }
      }
    }
    const linkKey = `node_modules/${info.name}`
    const linkEntry = pkgs[linkKey]
    if (!linkEntry || linkEntry.resolved !== info.relDir || linkEntry.link !== true) {
      fail('root-lockfile', join(REPO_ROOT, 'package-lock.json'), `Root package-lock.json is missing symlink entry "${linkKey}" -> "${info.relDir}"`)
    }
  }
}

function checkNoStaleAnywhereDeps(relPath, pkgJson, expectedClosure, category) {
  const expectedSet = new Set(expectedClosure)
  for (const dep of Object.keys(pkgJson?.dependencies ?? {})) {
    if (!dep.startsWith('@anywhereai/')) continue
    if (!expectedSet.has(dep)) {
      fail(
        category,
        join(REPO_ROOT, relPath),
        `Stale workspace dependency "${dep}" is not in expected runtime closure [${expectedClosure.join(', ')}]`,
      )
    }
  }
}

function checkRuntimeLockfile(relPath, lockJson, closure, category) {
  if (!lockJson) return
  if (lockJson.version !== rootVersion) {
    fail(category, join(REPO_ROOT, relPath), `Lockfile top-level version "${lockJson.version}" diverges from root "${rootVersion}"`)
  }
  const pkgs = lockJson.packages
  if (!pkgs || typeof pkgs !== 'object') {
    fail(category, join(REPO_ROOT, relPath), 'Lockfile is missing "packages" map')
    return
  }
  if (pkgs['']?.version !== rootVersion) {
    fail(category, join(REPO_ROOT, relPath), `Lockfile root package version "${pkgs['']?.version}" diverges from root "${rootVersion}"`)
  }
  const lockRootDeps = pkgs['']?.dependencies ?? {}
  const expectedSet = new Set(closure)
  for (const dep of Object.keys(lockRootDeps)) {
    if (dep.startsWith('@anywhereai/') && !expectedSet.has(dep)) {
      fail(category, join(REPO_ROOT, relPath), `Lockfile root contains stale workspace dependency "${dep}"`)
    }
  }
  for (const pkgName of closure) {
    const info = discovered.get(pkgName)
    if (!info) continue
    const expectedRef = `file:packages/${info.shortName}`
    if (lockRootDeps[pkgName] !== expectedRef) {
      fail(category, join(REPO_ROOT, relPath), `Lockfile root missing "${pkgName}": expected "${expectedRef}"`)
    }
    const lockPkgKey = `packages/${info.shortName}`
    const pkgEntry = pkgs[lockPkgKey]
    if (!pkgEntry) {
      fail(category, join(REPO_ROOT, relPath), `Lockfile missing entry "${lockPkgKey}"`)
    } else if (pkgEntry.version && pkgEntry.version !== info.version) {
      fail(category, join(REPO_ROOT, relPath), `Lockfile entry "${lockPkgKey}" version "${pkgEntry.version}" diverges from "${info.version}"`)
    }
    const linkKey = `node_modules/${pkgName}`
    const linkEntry = pkgs[linkKey]
    if (!linkEntry || linkEntry.resolved !== lockPkgKey || linkEntry.link !== true) {
      fail(category, join(REPO_ROOT, relPath), `Lockfile missing symlink entry "${linkKey}" -> "${lockPkgKey}"`)
    }
  }
}

// 3. Validate Manifest #1: `desktop/runtime-package.json` & lockfile
const desktopRuntimePkg = readJson('desktop/runtime-package.json')
const desktopRuntimeLock = readJson('desktop/runtime-package-lock.json')
checkNoStaleAnywhereDeps('desktop/runtime-package.json', desktopRuntimePkg, fullRuntimeClosure, 'manifest-1-desktop-runtime')
for (const pkgName of fullRuntimeClosure) {
  const info = discovered.get(pkgName)
  if (!info) continue
  const expectedRef = `file:packages/${info.shortName}`
  if (desktopRuntimePkg?.dependencies?.[pkgName] !== expectedRef) {
    fail(
      'manifest-1-desktop-runtime',
      join(REPO_ROOT, 'desktop/runtime-package.json'),
      `Missing or mismatched dependency "${pkgName}": expected "${expectedRef}", got "${desktopRuntimePkg?.dependencies?.[pkgName] ?? '(missing)'}"`,
    )
  }
}
checkRuntimeLockfile('desktop/runtime-package-lock.json', desktopRuntimeLock, fullRuntimeClosure, 'manifest-1-desktop-lock')

// 4. Validate Manifest #2: `desktop/scripts/runtime.mjs` (`WORKSPACE_PACKAGES`) + desktop verifiers
const desktopRuntimeMjs = readText('desktop/scripts/runtime.mjs')
const checkRuntimeCjs = readText('desktop/scripts/check-runtime.cjs')
const verifyPkgMjs = readText('desktop/scripts/verify-package.mjs')
for (const pkgName of fullRuntimeClosure) {
  const info = discovered.get(pkgName)
  if (!info) continue
  const pairRe = new RegExp(`\\[\\s*['"]${info.shortName}['"]\\s*,\\s*['"]${info.relDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]\\s*\\]`)
  if (!pairRe.test(desktopRuntimeMjs)) {
    fail('manifest-2-desktop-script', join(REPO_ROOT, 'desktop/scripts/runtime.mjs'), `WORKSPACE_PACKAGES missing ["${info.shortName}", "${info.relDir}"]`)
  }
  if (!checkRuntimeCjs.includes(`'${pkgName}'`) && !checkRuntimeCjs.includes(`"${pkgName}"`)) {
    fail('verifier-desktop-check', join(REPO_ROOT, 'desktop/scripts/check-runtime.cjs'), `REQUIRED_RUNTIME_PACKAGES missing "${pkgName}"`)
  }
  if (!verifyPkgMjs.includes(`'${pkgName}'`) && !verifyPkgMjs.includes(`"${pkgName}"`)) {
    fail('verifier-desktop-verify', join(REPO_ROOT, 'desktop/scripts/verify-package.mjs'), `requiredPkgs missing "${pkgName}"`)
  }
}

// 5. Validate Manifest #3: `ops/server-runtime-package.json`
const serverRuntimePkg = readJson('ops/server-runtime-package.json')
checkNoStaleAnywhereDeps('ops/server-runtime-package.json', serverRuntimePkg, fullRuntimeClosure, 'manifest-3-server-runtime')
for (const pkgName of fullRuntimeClosure) {
  const info = discovered.get(pkgName)
  if (!info) continue
  const expectedRef = `file:packages/${info.shortName}`
  if (serverRuntimePkg?.dependencies?.[pkgName] !== expectedRef) {
    fail(
      'manifest-3-server-runtime',
      join(REPO_ROOT, 'ops/server-runtime-package.json'),
      `Missing or mismatched dependency "${pkgName}": expected "${expectedRef}", got "${serverRuntimePkg?.dependencies?.[pkgName] ?? '(missing)'}"`,
    )
  }
}

// 6. Validate Manifest #4: `ops/build-server-bundle.mjs` (`requiredBuilds`) + `ops/verify-server-bundle.mjs`
const buildServerMjs = readText('ops/build-server-bundle.mjs')
const verifyServerMjs = readText('ops/verify-server-bundle.mjs')
for (const pkgName of fullRuntimeClosure) {
  const info = discovered.get(pkgName)
  if (!info) continue
  const pairRe = new RegExp(`\\[\\s*['"]${info.shortName}['"]\\s*,\\s*['"]${info.relDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]\\s*\\]`)
  if (!pairRe.test(buildServerMjs)) {
    fail('manifest-4-server-bundle', join(REPO_ROOT, 'ops/build-server-bundle.mjs'), `requiredBuilds missing ["${info.shortName}", "${info.relDir}"]`)
  }
  if (!verifyServerMjs.includes(`'${pkgName}'`) && !verifyServerMjs.includes(`"${pkgName}"`)) {
    fail('verifier-server-bundle', join(REPO_ROOT, 'ops/verify-server-bundle.mjs'), `REQUIRED_SERVER_PACKAGES missing "${pkgName}"`)
  }
}

// 7. Validate Manifest #5: `ops/runtime-package.json` & lockfile (Core-only release closure)
const opsRuntimePkg = readJson('ops/runtime-package.json')
const opsRuntimeLock = readJson('ops/runtime-package-lock.json')
checkNoStaleAnywhereDeps('ops/runtime-package.json', opsRuntimePkg, coreOnlyClosure, 'manifest-5-ops-runtime')
for (const pkgName of coreOnlyClosure) {
  const info = discovered.get(pkgName)
  if (!info) continue
  const expectedRef = `file:packages/${info.shortName}`
  if (opsRuntimePkg?.dependencies?.[pkgName] !== expectedRef) {
    fail(
      'manifest-5-ops-runtime',
      join(REPO_ROOT, 'ops/runtime-package.json'),
      `Missing or mismatched dependency "${pkgName}": expected "${expectedRef}", got "${opsRuntimePkg?.dependencies?.[pkgName] ?? '(missing)'}"`,
    )
  }
}
checkRuntimeLockfile('ops/runtime-package-lock.json', opsRuntimeLock, coreOnlyClosure, 'manifest-5-ops-lock')

// 8. Validate Manifest #6: `ops/build-release.mjs` (Core-only release script)
const buildReleaseMjs = readText('ops/build-release.mjs')
for (const pkgName of coreOnlyClosure) {
  const info = discovered.get(pkgName)
  if (!info) continue
  const pairRe = new RegExp(`\\[\\s*['"]${info.shortName}['"]\\s*,\\s*['"]${info.relDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]\\s*\\]`)
  if (!pairRe.test(buildReleaseMjs)) {
    fail('manifest-6-build-release', join(REPO_ROOT, 'ops/build-release.mjs'), `Release staging loop missing ["${info.shortName}", "${info.relDir}"]`)
  }
}

// 9. Validate Phase 2A–5 Plugin SDK, TestKit, Template & CLI workspace packages + built-in/repo plugin manifests
for (const requiredSdkPkg of [
  '@anywhereai/plugin-sdk',
  '@anywhereai/plugin-test-kit',
  '@anywhereai/plugin-template',
  '@anywhereai/create-plugin',
  '@anywhereai/plugin-cli',
]) {
  const info = discovered.get(requiredSdkPkg)
  if (!info) {
    fail('plugin-sdk-workspace', join(REPO_ROOT, 'package.json'), `Required plugin ecosystem workspace package "${requiredSdkPkg}" is missing`)
    continue
  }
  const pkgJson = readJson(`${info.relDir}/package.json`)
  if (!pkgJson) continue
  for (const scriptName of ['build', 'typecheck', 'test']) {
    if (!pkgJson.scripts?.[scriptName]) {
      fail('plugin-sdk-workspace', join(REPO_ROOT, `${info.relDir}/package.json`), `Package "${requiredSdkPkg}" missing required script "${scriptName}"`)
    }
  }
  if (!pkgJson.exports || !pkgJson.main || !pkgJson.types) {
    fail('plugin-sdk-workspace', join(REPO_ROOT, `${info.relDir}/package.json`), `Package "${requiredSdkPkg}" must declare main, types, and exports`)
  }
  if (requiredSdkPkg === '@anywhereai/plugin-sdk') {
    const sdkTypesSrc = readText(`${info.relDir}/src/types.ts`)
    const verMatch = /export const PLUGIN_SDK_VERSION = ['"]([^'"]+)['"]/.exec(sdkTypesSrc)
    if (!verMatch || verMatch[1] !== pkgJson.version) {
      fail('plugin-sdk-workspace', join(REPO_ROOT, `${info.relDir}/src/types.ts`), `PLUGIN_SDK_VERSION (${verMatch?.[1] ?? 'missing'}) must match package.json version (${pkgJson.version})`)
    }
    if (!pkgJson.exports?.['./sdui']) {
      fail('plugin-sdk-workspace', join(REPO_ROOT, `${info.relDir}/package.json`), `@anywhereai/plugin-sdk must export "./sdui" subpath`)
    }
  }
  if (requiredSdkPkg === '@anywhereai/create-plugin' || requiredSdkPkg === '@anywhereai/plugin-cli') {
    if (!pkgJson.bin || typeof pkgJson.bin !== 'object' || Object.keys(pkgJson.bin).length === 0) {
      fail('plugin-sdk-workspace', join(REPO_ROOT, `${info.relDir}/package.json`), `CLI package "${requiredSdkPkg}" must declare bin entrypoints`)
    }
  }
}

// 9b. Verify Phase 5 official developer docs (01..06) and `registry-repo-template/` blueprint files exist
for (const docFile of [
  'docs/plugins/01-getting-started.md',
  'docs/plugins/02-manifest-and-sdk.md',
  'docs/plugins/03-capabilities-tools-and-prompts.md',
  'docs/plugins/04-ui-sdui-and-webview.md',
  'docs/plugins/05-security-sidecar-and-migration.md',
  'docs/plugins/06-testing-packaging-and-publishing.md',
]) {
  const full = join(REPO_ROOT, docFile)
  if (!existsSync(full)) {
    fail('plugin-docs-missing', full, `Missing official Phase 5 developer guide: ${docFile}`)
  }
}

for (const regFile of [
  'registry-repo-template/README.md',
  'registry-repo-template/index.json',
  'registry-repo-template/revoked.json',
  'registry-repo-template/.github/CODEOWNERS',
  'registry-repo-template/.github/workflows/registry-pr-check.yml',
  'registry-repo-template/.github/workflows/registry-pr-comment.yml',
  'registry-repo-template/.github/workflows/registry-publish.yml',
  'registry-repo-template/schemas/plugin-entry.schema.json',
  'registry-repo-template/schemas/index.schema.json',
  'registry-repo-template/schemas/revoked.schema.json',
  'registry-repo-template/plugins/community.git-worktree.json',
  'registry-repo-template/plugins/community.literature.json',
  'registry-repo-template/scripts/validate-registry.mjs',
  'registry-repo-template/scripts/build-index.mjs',
  'registry-repo-template/scripts/sign-registry.mjs',
]) {
  const full = join(REPO_ROOT, regFile)
  if (!existsSync(full)) {
    fail('registry-template-missing', full, `Missing Phase 5 registry-repo-template file: ${regFile}`)
  }
}

// Validate any standalone `plugins/*/manifest.json` + official `packages/plugin-template/manifest.json`
const PLUGINS_ROOT = join(REPO_ROOT, 'plugins')
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{2,80}$/
const PLUGIN_SLUG_RE = /^[a-z0-9]{2,16}$/
const PLUGIN_TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,50}$/
const STRICT_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const manifestPathsToCheck = []
if (existsSync(PLUGINS_ROOT) && statSync(PLUGINS_ROOT).isDirectory()) {
  for (const ent of readdirSync(PLUGINS_ROOT, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue
    const mPath = join(PLUGINS_ROOT, ent.name, 'manifest.json')
    if (existsSync(mPath)) manifestPathsToCheck.push(mPath)
  }
}
const templateManifestPath = join(REPO_ROOT, 'packages/plugin-template/manifest.json')
if (existsSync(templateManifestPath)) manifestPathsToCheck.push(templateManifestPath)

for (const mPath of manifestPathsToCheck) {
  const mJson = readJson(relative(REPO_ROOT, mPath))
  if (!mJson) continue
  if (typeof mJson.id !== 'string' || !PLUGIN_ID_RE.test(mJson.id) || mJson.id.includes('..')) {
    fail('plugin-manifest', mPath, `Invalid plugin manifest id "${mJson.id}"`)
  }
  if (typeof mJson.slug !== 'string' || !PLUGIN_SLUG_RE.test(mJson.slug)) {
    fail('plugin-manifest', mPath, `Invalid plugin manifest slug "${mJson.slug}"`)
  }
  if (typeof mJson.version !== 'string' || !STRICT_SEMVER_RE.test(mJson.version)) {
    fail('plugin-manifest', mPath, `Invalid SemVer version "${mJson.version}" in "${mJson.id}"`)
  }
  if (mJson.pluginApiVersion !== '1.0') {
    fail('plugin-manifest', mPath, `Repo flagship/template plugin "${mJson.id}" must target frozen pluginApiVersion "1.0" (found "${mJson.pluginApiVersion}")`)
  }
  if (!mJson.migration || (!mJson.migration.export && !mJson.migration.exportMethod) || (!mJson.migration.import && !mJson.migration.importMethod)) {
    fail('plugin-manifest', mPath, `Repo flagship/template plugin "${mJson.id}" must declare a symmetric migration contract`)
  }
  if (typeof mJson.id === 'string' && !mJson.id.startsWith('anywhere.') && mJson.distribution?.builtin === true) {
    fail('plugin-manifest', mPath, `Community plugin "${mJson.id}" MUST NOT declare distribution.builtin === true`)
  }
  for (const tool of mJson.contributes?.tools ?? []) {
    if (tool?.officialAlias && mJson.distribution?.builtin === true) continue
    if (typeof tool?.name !== 'string' || !PLUGIN_TOOL_NAME_RE.test(tool.name)) {
      fail('plugin-manifest', mPath, `Invalid tool name "${String(tool?.name)}" in "${mJson.id}"`)
    }
    const wireName = `mcp__aa__${mJson.slug}_${tool?.name ?? ''}`
    if (wireName.length > 64) {
      fail('plugin-manifest', mPath, `Plugin tool wire name "${wireName}" exceeds 64 chars (${wireName.length})`)
    }
  }
}

// Verify all 5 built-in Tier 0 official plugins are present under `server/core/src/plugins/`
for (const builtinDir of ['anywhere-reports', 'anywhere-sources', 'anywhere-inbox', 'anywhere-daily', 'anywhere-docs']) {
  const entry = join(REPO_ROOT, 'server/core/src/plugins', builtinDir, 'index.ts')
  if (!existsSync(entry)) {
    fail('builtin-plugin-missing', entry, `Expected built-in official plugin module at server/core/src/plugins/${builtinDir}/index.ts`)
  }
}

// Verify flagship community showcase plugins are staged & verified across Desktop and Server packagers
for (const featuredDir of ['community-git-worktree', 'community-literature']) {
  for (const [category, relFile, text] of [
    ['featured-plugin-packaging', 'desktop/scripts/runtime.mjs', desktopRuntimeMjs],
    ['featured-plugin-packaging', 'desktop/scripts/check-runtime.cjs', checkRuntimeCjs],
    ['featured-plugin-packaging', 'desktop/scripts/verify-package.mjs', verifyPkgMjs],
    ['featured-plugin-packaging', 'ops/build-server-bundle.mjs', buildServerMjs],
    ['featured-plugin-packaging', 'ops/verify-server-bundle.mjs', verifyServerMjs],
    ['featured-plugin-packaging', 'ops/build-release.mjs', buildReleaseMjs],
  ]) {
    if (!text.includes(featuredDir)) {
      fail(category, join(REPO_ROOT, relFile), `Packager/verifier missing flagship community plugin "${featuredDir}"`)
    }
  }
}

if (violations.length > 0) {
  console.error(`\n[check-workspace-manifests] FAILED with ${violations.length} violation(s):\n`)
  for (const v of violations) {
    console.error(`  - [${v.category}] ${v.file}: ${v.detail}`)
  }
  console.error('')
  process.exit(1)
}

console.log(
  `[check-workspace-manifests] OK: version=${rootVersion}, workspacePkgs=${discovered.size}, fullRuntime=${fullRuntimeClosure.length} pkgs (${fullRuntimeClosure.join(', ')}), coreOnly=${coreOnlyClosure.length} pkgs; all 6 packaging manifests, lockfiles, SDK/TestKit & verifiers are in sync.`,
)
