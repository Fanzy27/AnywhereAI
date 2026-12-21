#!/usr/bin/env node
/**
 * Static validator for `Fanzy27/anywhereai-plugins` registry repository.
 * Zero external dependencies — safe to run inside `pull_request` (`contents: read`, zero secrets).
 *
 * Parity-aligned with Core `server/core/src/kernel/plugins/registry.ts` & `semver.ts`:
 *  - Rejects symlinks & non-JSON stray files in `plugins/`.
 *  - Enforces reserved `anywhere.*` namespace lock, no `..` in IDs/repos, unique `slug`,
 *    triple-immutable GitHub IDs (`githubRepoId`, `githubOwnerId`, `maintainers[].githubUserId`),
 *    strict SemVer & unique `versions[]`, frozen `pluginApiVersion === "1.0"`, credential-free HTTPS
 *    `assetUrl`, 64-hex `assetSha256`/`manifestSha256`, `capabilityTier` vs `indexingPolicy` consistency.
 *  - `revoked.json`: validates `keyId`, `generatedAt`/`expiresAt`, structural bounded-SemVer anti-footgun
 *    guardrails (splits on `||`, blocks `*`/`x`/unbounded ranges EVEN if `assetSha256` is present,
 *    forbids disabling `anywhere.*`).
 *  - `index.json`: validates `keyId`, `generatedAt`/`expiresAt`, unique IDs, exact plugin count,
 *    `slug` match, `metaPath`, and Merkle `detailSha256` / UTF-8 `detailSize`.
 */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{2,80}$/
const PLUGIN_SLUG_RE = /^[a-z0-9]{2,16}$/
const KEY_ID_RE = /^[A-Za-z0-9._-]{2,64}$/
const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9._-]{1,100}$/
const SHA256_RE = /^[0-9a-f]{64}$/
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
const SEMVER_V_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
const VALID_CATEGORIES = new Set(['productivity', 'knowledge', 'integration', 'devtools', 'research', 'agent', 'ui'])

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function parseSemver(raw) {
  if (typeof raw !== 'string') return null
  const m = SEMVER_V_RE.exec(raw.trim())
  if (!m) return null
  const major = Number(m[1])
  const minor = Number(m[2])
  const patch = Number(m[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null
  const prerelease = m[4] ? m[4].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : []
  return { major, minor, patch, prerelease }
}

function compareSemver(a, b) {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  if (a.patch !== b.patch) return a.patch - b.patch
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1
  for (let i = 0; i < Math.max(a.prerelease.length, b.prerelease.length); i++) {
    const ai = a.prerelease[i]
    const bi = b.prerelease[i]
    if (ai === undefined) return -1
    if (bi === undefined) return 1
    if (ai === bi) continue
    if (typeof ai === 'number' && typeof bi === 'number') return ai - bi
    if (typeof ai === 'number') return -1
    if (typeof bi === 'number') return 1
    return String(ai) < String(bi) ? -1 : 1
  }
  return 0
}

function parseClauseComparators(rawClause) {
  const trimmed = rawClause.trim()
  if (!trimmed) return null
  const hyphen = /^([^\s]+)\s+-\s+([^\s]+)$/.exec(trimmed)
  if (hyphen) {
    const lo = parseSemver(hyphen[1])
    const hi = parseSemver(hyphen[2])
    if (!lo || !hi) return null
    return [{ op: '>=', ver: lo }, { op: '<=', ver: hi }]
  }
  const normalized = trimmed.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1')
  const tokens = normalized.split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return null
  const comps = []
  for (const tok of tokens) {
    if (tok === '*' || tok === 'x' || tok === 'X' || tok === '*.x' || tok === 'x.x' || tok === '*.*' || tok === '*.*.*' || tok === 'x.x.x') {
      comps.push({ op: '>=', ver: { major: 0, minor: 0, patch: 0, prerelease: [0] } })
      continue
    }
    if (tok.startsWith('^')) {
      const v = parseSemver(tok.slice(1))
      if (!v) return null
      const upper = v.major > 0 ? { major: v.major + 1, minor: 0, patch: 0, prerelease: [0] }
        : v.minor > 0 ? { major: 0, minor: v.minor + 1, patch: 0, prerelease: [0] }
        : { major: 0, minor: 0, patch: v.patch + 1, prerelease: [0] }
      comps.push({ op: '>=', ver: v }, { op: '<', ver: upper })
      continue
    }
    if (tok.startsWith('~')) {
      const v = parseSemver(tok.slice(1))
      if (!v) return null
      comps.push({ op: '>=', ver: v }, { op: '<', ver: { major: v.major, minor: v.minor + 1, patch: 0, prerelease: [0] } })
      continue
    }
    const m = /^(>=|<=|>|<|=)?(.+)$/.exec(tok)
    if (!m) return null
    const v = parseSemver(m[2])
    if (!v) return null
    comps.push({ op: m[1] || '=', ver: v })
  }
  return comps.length > 0 ? comps : null
}

/** 1:1 parity with Core `semver.ts:isUnboundedOrWildcardRange()`. */
export function isUnboundedOrWildcardRange(range) {
  if (typeof range !== 'string' || !range.trim()) return true
  const rawClauses = range.split('||')
  for (const rawClause of rawClauses) {
    const trimmed = rawClause.trim()
    if (!trimmed) return true
    if (/(?:^|\s|\.)(?:\*|x|X)(?:$|\s|\.)/.test(trimmed) || trimmed === '*' || trimmed === 'x' || trimmed === 'X') {
      return true
    }
    const comps = parseClauseComparators(trimmed)
    if (!comps) return true
    const upperBounds = comps.filter((c) => c.op === '=' || c.op === '<' || c.op === '<=')
    if (upperBounds.length === 0) return true
    const tightestUpper = upperBounds.reduce((min, c) => (compareSemver(c.ver, min.ver) < 0 ? c : min))
    if (tightestUpper.ver.major >= 100) return true
  }
  return false
}

function isSafeHttpsUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('https://')) return false
  try {
    const u = new URL(rawUrl)
    if (u.protocol !== 'https:' || u.username || u.password) return false
    if (u.hostname.includes('%') || u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1') return false
    return true
  } catch {
    return false
  }
}

export function validateRegistryDirectory(rootDir) {
  const root = resolve(rootDir)
  const errors = []
  const warnings = []
  const pluginsDir = join(root, 'plugins')
  const seenSlugs = new Map()
  const pluginSummaries = []
  const rawPluginMeta = new Map()

  if (!existsSync(pluginsDir)) {
    errors.push('Missing plugins/ directory')
  } else {
    const allEntries = readdirSync(pluginsDir).sort()
    const files = []
    for (const ent of allEntries) {
      const fullPath = join(pluginsDir, ent)
      const lst = lstatSync(fullPath)
      if (lst.isSymbolicLink()) {
        errors.push(`plugins/${ent}: symlinks are forbidden in registry`)
        continue
      }
      if (!ent.endsWith('.json') || !lst.isFile()) {
        errors.push(`plugins/${ent}: unexpected non-JSON file or directory inside plugins/`)
        continue
      }
      files.push(ent)
    }

    for (const file of files) {
      const fullPath = join(pluginsDir, file)
      const rawBuf = readFileSync(fullPath)
      let doc
      try {
        doc = JSON.parse(rawBuf.toString('utf8'))
      } catch (err) {
        errors.push(`plugins/${file}: invalid JSON (${err.message})`)
        continue
      }
      const expectedId = file.slice(0, -'.json'.length)
      if (doc.id !== expectedId) {
        errors.push(`plugins/${file}: id "${doc.id}" must match filename "${expectedId}"`)
      }
      if (typeof doc.id !== 'string' || !PLUGIN_ID_RE.test(doc.id) || doc.id.includes('..')) {
        errors.push(`plugins/${file}: invalid plugin id "${doc.id}"`)
      } else if (doc.id.startsWith('anywhere.')) {
        errors.push(`plugins/${file}: reserved official namespace "anywhere.*" is forbidden in community registry`)
      }
      if (typeof doc.slug !== 'string' || !PLUGIN_SLUG_RE.test(doc.slug)) {
        errors.push(`plugins/${file}: invalid slug "${doc.slug}"`)
      } else if (seenSlugs.has(doc.slug)) {
        errors.push(`plugins/${file}: duplicate slug "${doc.slug}" (already used by ${seenSlugs.get(doc.slug)})`)
      } else {
        seenSlugs.set(doc.slug, doc.id)
      }
      if (typeof doc.repo !== 'string' || !REPO_RE.test(doc.repo) || doc.repo.includes('..') || doc.repo.endsWith('/.')) {
        errors.push(`plugins/${file}: invalid GitHub repo "${doc.repo}"`)
      }
      if (!Number.isSafeInteger(doc.githubRepoId) || doc.githubRepoId <= 0) {
        errors.push(`plugins/${file}: missing positive integer githubRepoId`)
      }
      if (!Number.isSafeInteger(doc.githubOwnerId) || doc.githubOwnerId <= 0) {
        errors.push(`plugins/${file}: missing positive integer githubOwnerId`)
      }
      if (!Array.isArray(doc.maintainers) || doc.maintainers.length === 0) {
        errors.push(`plugins/${file}: must declare at least one maintainer with githubUserId`)
      } else {
        for (const m of doc.maintainers) {
          if (!m || typeof m.github !== 'string' || !m.github.trim() || !Number.isSafeInteger(m.githubUserId) || m.githubUserId <= 0) {
            errors.push(`plugins/${file}: invalid maintainer entry ${JSON.stringify(m)}`)
          }
        }
      }
      if (!['verified', 'community'].includes(doc.trustTier)) {
        errors.push(`plugins/${file}: trustTier must be "verified" or "community"`)
      }
      if (!['high_risk_human_gate', 'low_risk_auto_index'].includes(doc.capabilityTier)) {
        errors.push(`plugins/${file}: invalid capabilityTier "${doc.capabilityTier}"`)
      }
      if (
        doc.capabilityTier === 'high_risk_human_gate'
        && doc.releaseChannel?.indexingPolicy === 'auto_index_low_risk_delayed_24h'
      ) {
        errors.push(`plugins/${file}: high_risk_human_gate plugin cannot use auto_index_low_risk_delayed_24h indexingPolicy`)
      }
      if (!Array.isArray(doc.categories) || doc.categories.length === 0 || doc.categories.some((c) => !VALID_CATEGORIES.has(c))) {
        errors.push(`plugins/${file}: invalid categories`)
      }
      if (doc.homepage !== undefined && !isSafeHttpsUrl(doc.homepage)) {
        errors.push(`plugins/${file}: homepage must be a valid credential-free https:// URL`)
      }
      if (typeof doc.license !== 'string' || !doc.license.trim()) {
        errors.push(`plugins/${file}: missing license`)
      }
      if (typeof doc.latestVersion !== 'string' || !SEMVER_RE.test(doc.latestVersion)) {
        errors.push(`plugins/${file}: latestVersion "${doc.latestVersion}" must be valid SemVer`)
      }
      if (!Array.isArray(doc.versions) || doc.versions.length === 0) {
        errors.push(`plugins/${file}: must declare at least one version`)
      } else {
        const maintainerIds = new Set((doc.maintainers ?? []).map((m) => m.githubUserId))
        const seenVersions = new Set()
        let hasLatest = false
        for (const v of doc.versions) {
          if (typeof v.version !== 'string' || !SEMVER_RE.test(v.version)) {
            errors.push(`plugins/${file}: invalid SemVer version "${v.version}"`)
          } else if (seenVersions.has(v.version)) {
            errors.push(`plugins/${file}: duplicate version "${v.version}"`)
          } else {
            seenVersions.add(v.version)
          }
          if (v.version === doc.latestVersion) hasLatest = true
          if (v.pluginApiVersion !== '1.0') {
            errors.push(`plugins/${file}@${v.version}: pluginApiVersion must be frozen "1.0" (got "${v.pluginApiVersion}")`)
          }
          if (!isSafeHttpsUrl(v.assetUrl)) {
            errors.push(`plugins/${file}@${v.version}: assetUrl must be a valid credential-free public https:// URL`)
          }
          if (typeof v.assetSha256 !== 'string' || !SHA256_RE.test(v.assetSha256)) {
            errors.push(`plugins/${file}@${v.version}: invalid 64-hex assetSha256`)
          }
          if (v.manifestSha256 !== undefined && (typeof v.manifestSha256 !== 'string' || !SHA256_RE.test(v.manifestSha256))) {
            errors.push(`plugins/${file}@${v.version}: invalid 64-hex manifestSha256`)
          }
          if (v.releaseAuthorUserId !== undefined && (!Number.isSafeInteger(v.releaseAuthorUserId) || !maintainerIds.has(v.releaseAuthorUserId))) {
            errors.push(`plugins/${file}@${v.version}: releaseAuthorUserId ${v.releaseAuthorUserId} not in maintainers`)
          }
          if (!v.engines || typeof v.engines.anywhereai !== 'string' || !v.engines.anywhereai.trim()) {
            errors.push(`plugins/${file}@${v.version}: missing engines.anywhereai`)
          }
        }
        if (!hasLatest) {
          errors.push(`plugins/${file}: latestVersion "${doc.latestVersion}" not found in versions[]`)
        }
      }

      rawPluginMeta.set(doc.id, {
        metaPath: `plugins/${file}`,
        detailSha256: sha256Hex(rawBuf),
        detailSize: rawBuf.byteLength,
        doc,
      })
      pluginSummaries.push({
        id: doc.id,
        slug: doc.slug,
        latestVersion: doc.latestVersion,
        trustTier: doc.trustTier,
        capabilityTier: doc.capabilityTier,
        githubRepoId: doc.githubRepoId,
        githubOwnerId: doc.githubOwnerId,
      })
    }
  }

  // Validate revoked.json
  const revokedPath = join(root, 'revoked.json')
  if (!existsSync(revokedPath)) {
    errors.push('Missing revoked.json')
  } else if (lstatSync(revokedPath).isSymbolicLink()) {
    errors.push('revoked.json must not be a symlink')
  } else {
    try {
      const rev = JSON.parse(readFileSync(revokedPath, 'utf8'))
      if (rev.schemaVersion !== '1.0' || !Number.isSafeInteger(rev.serial) || rev.serial < 1 || !Array.isArray(rev.revocations)) {
        errors.push('revoked.json: invalid schemaVersion, serial, or revocations[]')
      } else {
        if (typeof rev.keyId !== 'string' || !KEY_ID_RE.test(rev.keyId)) {
          errors.push(`revoked.json: invalid keyId "${rev.keyId}"`)
        }
        const genMs = typeof rev.generatedAt === 'string' ? Date.parse(rev.generatedAt) : NaN
        const expMs = typeof rev.expiresAt === 'string' ? Date.parse(rev.expiresAt) : NaN
        if (Number.isNaN(genMs) || Number.isNaN(expMs) || expMs <= genMs) {
          errors.push('revoked.json: invalid generatedAt/expiresAt timestamps')
        }
        for (const item of rev.revocations) {
          if (typeof item.pluginId !== 'string' || !PLUGIN_ID_RE.test(item.pluginId) || item.pluginId.includes('..')) {
            errors.push(`revoked.json: invalid pluginId "${item.pluginId}"`)
          }
          if (!['advisory', 'disable', 'critical_malware'].includes(item.severity)) {
            errors.push(`revoked.json: invalid severity "${item.severity}"`)
          }
          if (item.severity !== 'advisory' && String(item.pluginId).toLowerCase().startsWith('anywhere.')) {
            errors.push(`revoked.json guardrail: official plugin "${item.pluginId}" cannot be revoked with severity "${item.severity}"`)
          }
          if (item.assetSha256 !== undefined && (typeof item.assetSha256 !== 'string' || !SHA256_RE.test(item.assetSha256))) {
            errors.push(`revoked.json: invalid 64-hex assetSha256 for "${item.pluginId}"`)
          }
          const rawRange = typeof item.affectedVersions === 'string' ? item.affectedVersions.trim() : ''
          if (rawRange) {
            if (item.severity !== 'advisory' && isUnboundedOrWildcardRange(rawRange)) {
              errors.push(`revoked.json guardrail: unbounded/wildcard affectedVersions "${rawRange}" forbidden for "${item.severity}"`)
            }
          } else if (!item.assetSha256) {
            errors.push(`revoked.json guardrail: "${item.pluginId}" must specify bounded affectedVersions or assetSha256`)
          }
          if (!item.reason || typeof item.reason.zh !== 'string' || !item.reason.zh.trim() || typeof item.reason.en !== 'string' || !item.reason.en.trim()) {
            errors.push(`revoked.json: "${item.pluginId}" missing bilingual reason.{zh,en}`)
          }
          if (typeof item.issuedAt !== 'string' || Number.isNaN(Date.parse(item.issuedAt))) {
            errors.push(`revoked.json: "${item.pluginId}" invalid issuedAt timestamp`)
          }
        }
      }
    } catch (err) {
      errors.push(`revoked.json: invalid JSON (${err.message})`)
    }
  }

  // Validate index.json Merkle anchors if present
  const indexPath = join(root, 'index.json')
  if (existsSync(indexPath)) {
    if (lstatSync(indexPath).isSymbolicLink()) {
      errors.push('index.json must not be a symlink')
    } else {
      try {
        const idx = JSON.parse(readFileSync(indexPath, 'utf8'))
        if (idx.schemaVersion !== '1.0' || !Number.isSafeInteger(idx.serial) || idx.serial < 1 || !Array.isArray(idx.plugins)) {
          errors.push('index.json: invalid schemaVersion, serial, or plugins[]')
        } else {
          if (typeof idx.keyId !== 'string' || !KEY_ID_RE.test(idx.keyId)) {
            errors.push(`index.json: invalid keyId "${idx.keyId}"`)
          }
          const genMs = typeof idx.generatedAt === 'string' ? Date.parse(idx.generatedAt) : NaN
          const expMs = typeof idx.expiresAt === 'string' ? Date.parse(idx.expiresAt) : NaN
          if (Number.isNaN(genMs) || Number.isNaN(expMs) || expMs <= genMs) {
            errors.push('index.json: invalid generatedAt/expiresAt timestamps')
          }
          const seenIndexIds = new Set()
          for (const entry of idx.plugins) {
            if (seenIndexIds.has(entry.id)) {
              errors.push(`index.json: duplicate entry "${entry.id}"`)
              continue
            }
            seenIndexIds.add(entry.id)
            const actual = rawPluginMeta.get(entry.id)
            if (!actual) {
              errors.push(`index.json: entry "${entry.id}" has no corresponding plugins/${entry.id}.json`)
              continue
            }
            if (entry.slug !== actual.doc.slug) {
              errors.push(`index.json: entry "${entry.id}" slug mismatch (${entry.slug} vs ${actual.doc.slug})`)
            }
            if (entry.metaPath !== actual.metaPath) {
              errors.push(`index.json: entry "${entry.id}" metaPath mismatch (${entry.metaPath} vs ${actual.metaPath})`)
            }
            if (entry.detailSha256 !== actual.detailSha256) {
              errors.push(`index.json: Merkle detailSha256 mismatch for "${entry.id}" (expected ${actual.detailSha256}, found ${entry.detailSha256})`)
            }
            if (entry.detailSize !== actual.detailSize) {
              errors.push(`index.json: Merkle detailSize mismatch for "${entry.id}" (expected ${actual.detailSize}, found ${entry.detailSize})`)
            }
          }
          if (idx.plugins.length !== rawPluginMeta.size) {
            errors.push(`index.json has ${idx.plugins.length} plugin(s), while plugins/ has ${rawPluginMeta.size}; run build-index.mjs to synchronize`)
          }
        }
      } catch (err) {
        errors.push(`index.json: invalid JSON (${err.message})`)
      }
    }
  }

  return {
    ok: errors.length === 0,
    pluginCount: pluginSummaries.length,
    plugins: pluginSummaries,
    errors,
    warnings,
  }
}

export function renderReportMarkdown(report) {
  const lines = [
    `## AnywhereAI Registry Static Validation: ${report.ok ? 'PASS' : 'FAILED'}`,
    '',
    `- Plugins checked: **${report.pluginCount}**`,
    `- Errors: **${report.errors.length}**`,
    `- Warnings: **${report.warnings.length}**`,
    '',
  ]
  if (report.plugins.length > 0) {
    lines.push('| Plugin ID | Slug | Latest | Tier | Capability Gate | GitHub Repo ID | Owner ID |')
    lines.push('|---|---|---|---|---|---|---|')
    for (const p of report.plugins) {
      lines.push(`| ${p.id} | ${p.slug} | ${p.latestVersion} | ${p.trustTier} | ${p.capabilityTier} | ${p.githubRepoId} | ${p.githubOwnerId} |`)
    }
    lines.push('')
  }
  if (report.errors.length > 0) {
    lines.push('### Errors')
    for (const e of report.errors) lines.push(`- ${e}`)
    lines.push('')
  }
  if (report.warnings.length > 0) {
    lines.push('### Warnings')
    for (const w of report.warnings) lines.push(`- ${w}`)
    lines.push('')
  }
  return lines.join('\n')
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href
if (isMain) {
  const args = process.argv.slice(2)
  const argVal = (flag) => {
    const i = args.indexOf(flag)
    return i >= 0 ? args[i + 1] : undefined
  }
  const dir = argVal('--dir') ?? process.cwd()
  const reportJsonPath = argVal('--report-json')
  const reportMdPath = argVal('--report-md')
  const report = validateRegistryDirectory(dir)
  const md = renderReportMarkdown(report)
  if (reportJsonPath) writeFileSync(reportJsonPath, JSON.stringify(report, null, 2) + '\n', 'utf8')
  if (reportMdPath) writeFileSync(reportMdPath, md, 'utf8')
  if (report.ok) {
    console.log(`[validate-registry] OK: ${report.pluginCount} plugin(s) validated with 0 errors.`)
  } else {
    console.error(`[validate-registry] FAILED with ${report.errors.length} error(s):`)
    for (const e of report.errors) console.error(`  - ${e}`)
    process.exit(1)
  }
}
