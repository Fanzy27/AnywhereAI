#!/usr/bin/env node
/**
 * Deterministic Merkle index & revocation refresher for `Fanzy27/anywhereai-plugins`.
 * - Computes exact UTF-8 byte `detailSize` and SHA-256 `detailSha256` for every `plugins/*.json`.
 * - Selects the highest SemVer stable release for `channels.stable` (stripping `+build` metadata).
 * - Derives `engines.anywhereai` from the stable channel release when available so prereleases never
 *   accidentally hide stable plugins on stable hosts.
 * - Recursively canonicalizes object key ordering for 100% byte-exact determinism.
 */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function parseSemver(ver) {
  if (typeof ver !== 'string') return null
  const m = SEMVER_RE.exec(ver.trim())
  if (!m) return null
  const prerelease = m[4] ? m[4].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : []
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), prerelease }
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

function isPrerelease(ver) {
  if (typeof ver !== 'string') return false
  const noBuild = ver.split('+')[0]
  return noBuild.includes('-')
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value && typeof value === 'object') {
    const out = {}
    for (const k of Object.keys(value).sort()) {
      if (value[k] !== undefined) out[k] = canonicalize(value[k])
    }
    return out
  }
  return value
}

export function buildDeterministicIndex(opts) {
  const root = resolve(opts.dir)
  const pluginsDir = join(root, 'plugins')
  const files = readdirSync(pluginsDir).filter((f) => f.endsWith('.json')).sort()
  const generatedAtDate = opts.generatedAt ? new Date(opts.generatedAt) : new Date()
  if (Number.isNaN(generatedAtDate.getTime())) {
    throw new Error(`Invalid generatedAt timestamp: ${String(opts.generatedAt)}`)
  }
  const ttlHours = Number(opts.ttlHours ?? 48)
  if (!Number.isFinite(ttlHours) || ttlHours <= 0) {
    throw new Error(`Invalid ttlHours: ${String(opts.ttlHours)}`)
  }
  const expiresAtDate = new Date(generatedAtDate.getTime() + ttlHours * 3600 * 1000)

  let serial = Number(opts.serial ?? 0)
  if (!Number.isSafeInteger(serial) || serial < 1) {
    const existingIndexPath = join(root, 'index.json')
    if (existsSync(existingIndexPath)) {
      try {
        const prev = JSON.parse(readFileSync(existingIndexPath, 'utf8'))
        serial = (Number(prev.serial) || 0) + 1
      } catch {
        serial = 1
      }
    } else {
      serial = 1
    }
  }

  const plugins = []
  for (const file of files) {
    const fullPath = join(pluginsDir, file)
    if (lstatSync(fullPath).isSymbolicLink()) {
      throw new Error(`Symlink forbidden in plugins/: ${file}`)
    }
    const rawBuf = readFileSync(fullPath)
    const doc = JSON.parse(rawBuf.toString('utf8'))
    const expectedId = file.slice(0, -'.json'.length)
    if (doc.id !== expectedId) {
      throw new Error(`plugins/${file}: id "${doc.id}" does not match filename "${expectedId}"`)
    }

    const versions = Array.isArray(doc.versions) ? doc.versions : []
    // Pick highest SemVer non-prerelease version for `channels.stable` and highest overall SemVer for `channels.prerelease`
    const parsedVersions = versions
      .filter((v) => typeof v.version === 'string' && parseSemver(v.version))
      .sort((a, b) => compareSemver(parseSemver(b.version), parseSemver(a.version)))
    const stableEntries = parsedVersions.filter((v) => !isPrerelease(v.version))
    const stableEntry = stableEntries[0]
    const stableVer = stableEntry?.version
    const prereleaseVer = parsedVersions[0]?.version ?? doc.latestVersion
    const latestEntry = versions.find((v) => v.version === doc.latestVersion) ?? versions[0]
    // Prefer stable channel engine constraint so a prerelease engine bump doesn't hide the plugin on stable hosts
    const engineSource = stableEntry ?? latestEntry

    plugins.push(canonicalize({
      id: doc.id,
      slug: doc.slug,
      trustTier: doc.trustTier,
      capabilityTier: doc.capabilityTier,
      latestVersion: doc.latestVersion,
      reviewed: Boolean((stableEntry ?? latestEntry)?.reviewed === true),
      channels: {
        ...(stableVer ? { stable: stableVer } : {}),
        ...(prereleaseVer ? { prerelease: prereleaseVer } : {}),
      },
      metaPath: `plugins/${file}`,
      detailSha256: sha256Hex(rawBuf),
      detailSize: rawBuf.byteLength,
      categories: [...(doc.categories ?? [])],
      tags: [...(doc.tags ?? [])],
      ...(engineSource?.engines?.anywhereai ? { engines: { anywhereai: engineSource.engines.anywhereai } } : {}),
      ...(doc.localization ? { localization: doc.localization } : {}),
    }))
  }
  plugins.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

  return {
    schemaVersion: '1.0',
    serial,
    generatedAt: generatedAtDate.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    expiresAt: expiresAtDate.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    keyId: opts.keyId ?? 'aa-reg-2026-v1',
    plugins,
  }
}

/** Refresh `revoked.json` monotonic serial, generatedAt, expiresAt (+24h), and keyId deterministically. */
export function refreshRevokedDocument(opts) {
  const srcPath = resolve(opts.revokedPath)
  const doc = JSON.parse(readFileSync(srcPath, 'utf8'))
  const generatedAtDate = opts.generatedAt ? new Date(opts.generatedAt) : new Date()
  if (Number.isNaN(generatedAtDate.getTime())) {
    throw new Error(`Invalid generatedAt timestamp: ${String(opts.generatedAt)}`)
  }
  const ttlHours = Number(opts.ttlHours ?? 24)
  if (!Number.isFinite(ttlHours) || ttlHours <= 0) {
    throw new Error(`Invalid ttlHours: ${String(opts.ttlHours)}`)
  }
  const expiresAtDate = new Date(generatedAtDate.getTime() + ttlHours * 3600 * 1000)
  let serial = Number(opts.serial ?? 0)
  if (!Number.isSafeInteger(serial) || serial < 1) {
    serial = (Number(doc.serial) || 0) + 1
  }
  return {
    schemaVersion: '1.0',
    serial,
    generatedAt: generatedAtDate.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    expiresAt: expiresAtDate.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    keyId: opts.keyId ?? doc.keyId ?? 'aa-reg-2026-v1',
    revocations: Array.isArray(doc.revocations) ? doc.revocations.map(canonicalize) : [],
  }
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href
if (isMain) {
  const args = process.argv.slice(2)
  const argVal = (flag) => {
    const i = args.indexOf(flag)
    return i >= 0 ? args[i + 1] : undefined
  }
  const refreshRevokedSrc = argVal('--refresh-revoked')
  if (refreshRevokedSrc) {
    const outPath = argVal('--out') ?? resolve(refreshRevokedSrc)
    const revDoc = refreshRevokedDocument({
      revokedPath: refreshRevokedSrc,
      serial: argVal('--serial') ? Number(argVal('--serial')) : undefined,
      keyId: argVal('--key-id') ?? process.env.AA_REGISTRY_KEY_ID ?? 'aa-reg-2026-v1',
      generatedAt: argVal('--generated-at'),
      ttlHours: argVal('--ttl-hours') ? Number(argVal('--ttl-hours')) : 24,
    })
    writeFileSync(outPath, JSON.stringify(revDoc, null, 2) + '\n', 'utf8')
    console.log(`[build-index] Refreshed ${outPath} (serial=${revDoc.serial}, revocations=${revDoc.revocations.length})`)
  } else {
    const dir = argVal('--dir') ?? process.cwd()
    const outPath = argVal('--out') ?? join(resolve(dir), 'index.json')
    const indexDoc = buildDeterministicIndex({
      dir,
      serial: argVal('--serial') ? Number(argVal('--serial')) : undefined,
      keyId: argVal('--key-id') ?? process.env.AA_REGISTRY_KEY_ID ?? 'aa-reg-2026-v1',
      generatedAt: argVal('--generated-at'),
      ttlHours: argVal('--ttl-hours') ? Number(argVal('--ttl-hours')) : 48,
    })
    writeFileSync(outPath, JSON.stringify(indexDoc, null, 2) + '\n', 'utf8')
    console.log(`[build-index] Wrote ${outPath} (serial=${indexDoc.serial}, plugins=${indexDoc.plugins.length})`)
  }
}
