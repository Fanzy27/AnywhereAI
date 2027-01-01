#!/usr/bin/env node
/**
 * Builds a verified lightweight Web UI hot-update bundle (`anywhereai-web-bundle.tar.gz`)
 * from `web/dist` so Desktop clients can apply UI/frontend updates (~6 MB) instantly
 * without re-downloading a 200+ MB native installer or restarting Electron.
 *
 * Usage:
 *   node ops/build-web-bundle.mjs \
 *     [--web-dir web/dist] \
 *     [--version 0.1.3] \
 *     [--min-native-version 0.1.2] \
 *     [--out release-artifacts]
 */
import { execFileSync } from 'node:child_process'
import { createHash, sign as cryptoSign } from 'node:crypto'
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url))

export function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

export function sha256File(filePath) {
  return sha256Buffer(readFileSync(filePath))
}

export function computeDefaultMinNativeVersion(version) {
  const cleaned = String(version || '').trim().replace(/^v/i, '')
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(cleaned)
  if (!m) return '0.1.2'
  // Default compatibility floor: same minor line (e.g. 0.1.3 hot-bundle runs on >= 0.1.0 native shells;
  // prerelease 0.2.0-dev.3 uses 0.2.0-0 so 0.2.0-dev.2 shells remain eligible while 0.1.x stays blocked)
  // unless `package.json -> anywhereai.webCompatMinNativeVersion` or `--min-native-version` pins a higher floor.
  const isPre = cleaned.split('+')[0].includes('-')
  return isPre ? `${Number(m[1])}.${Number(m[2])}.0-0` : `${Number(m[1])}.${Number(m[2])}.0`
}

function compareCoreVersionTriplet(a, b) {
  const ma = /^(\d+)\.(\d+)\.(\d+)/.exec(String(a || '').trim().replace(/^v/i, ''))
  const mb = /^(\d+)\.(\d+)\.(\d+)/.exec(String(b || '').trim().replace(/^v/i, ''))
  if (!ma || !mb) return 0
  for (let i = 1; i <= 3; i++) {
    const da = Number(ma[i])
    const db = Number(mb[i])
    if (da !== db) return da > db ? 1 : -1
  }
  return 0
}

export function resolveMinNativeFloor(pkgMinNative, sameMinorFloor, webVersion = '') {
  if (!pkgMinNative) return sameMinorFloor
  const cleanPkg = String(pkgMinNative).trim().replace(/^v/i, '')
  const pkgIsPre = cleanPkg.split('+')[0].includes('-')
  const sameIsPre = String(sameMinorFloor).split('+')[0].includes('-')
  const cmp = compareCoreVersionTriplet(cleanPkg, sameMinorFloor)
  if (cmp < 0) return sameMinorFloor
  if (cmp === 0) {
    return sameIsPre && !pkgIsPre ? sameMinorFloor : cleanPkg
  }
  if (
    !pkgIsPre &&
    webVersion &&
    String(webVersion).split('+')[0].includes('-') &&
    compareCoreVersionTriplet(cleanPkg, webVersion) === 0
  ) {
    return `${cleanPkg.split('+')[0]}-0`
  }
  return cleanPkg
}

export function collectWebFiles(rootDir) {
  const files = {}
  const walk = (dir) => {
    const entries = readdirSync(dir).sort()
    for (const name of entries) {
      if (name === '.DS_Store' || name === 'web-bundle-manifest.json') continue
      const full = join(dir, name)
      const st = lstatSync(full)
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to package symlink inside web bundle: ${relative(rootDir, full)}`)
      }
      if (st.isDirectory()) {
        walk(full)
      } else if (st.isFile()) {
        const rel = relative(rootDir, full).split(sep).join(posix.sep)
        if (!rel || rel.startsWith('/') || rel.split('/').includes('..')) {
          throw new Error(`Unsafe relative path in web bundle: ${rel}`)
        }
        files[rel] = sha256File(full)
      }
    }
  }
  walk(rootDir)
  return files
}

export function canonicalManifestPayload(manifest) {
  const sortedFiles = Object.keys(manifest.files || {})
    .sort()
    .map((k) => [k, manifest.files[k]])
  return JSON.stringify({
    schemaVersion: manifest.schemaVersion,
    webVersion: manifest.webVersion,
    minNativeVersion: manifest.minNativeVersion,
    entry: manifest.entry,
    files: sortedFiles,
  })
}

export function buildWebBundle(opts = {}) {
  const webDir = resolve(opts.webDir || join(REPO_ROOT, 'web', 'dist'))
  const outDir = resolve(opts.outDir || join(REPO_ROOT, 'dist'))
  const rootPkgPath = join(REPO_ROOT, 'package.json')
  const rootPkg = existsSync(rootPkgPath) ? JSON.parse(readFileSync(rootPkgPath, 'utf8')) : {}
  const pkgVersion = rootPkg.version || '0.1.2'
  const pkgMinNative = typeof rootPkg?.anywhereai?.webCompatMinNativeVersion === 'string'
    ? rootPkg.anywhereai.webCompatMinNativeVersion.trim()
    : ''

  const webVersion = String(opts.version || pkgVersion).trim().replace(/^v/i, '')
  const sameMinorFloor = computeDefaultMinNativeVersion(webVersion)
  const minNativeVersion = String(
    opts.minNativeVersion || process.env.AA_WEB_MIN_NATIVE_VERSION || resolveMinNativeFloor(pkgMinNative, sameMinorFloor, webVersion),
  ).trim().replace(/^v/i, '')

  if (!existsSync(join(webDir, 'index.html'))) {
    throw new Error(`Missing web build output: ${join(webDir, 'index.html')}. Run web build first.`)
  }

  const stage = mkdtempSync(join(tmpdir(), 'aa-web-bundle-'))
  chmodSync(stage, 0o755)
  try {
    cpSync(webDir, stage, { recursive: true })
    const files = collectWebFiles(stage)
    if (!files['index.html']) {
      throw new Error('web bundle is missing index.html')
    }

    const manifest = {
      schemaVersion: 1,
      webVersion,
      minNativeVersion,
      builtAt: opts.builtAt || new Date().toISOString(),
      entry: 'index.html',
      fileCount: Object.keys(files).length,
      files,
    }

    // Strictly isolated signing key: never fall back to AA_RELEASE_SIGN_KEY (OPUS-M-P0-3 / P2-7).
    const signKeyPem = String(opts.signKeyPem || process.env.AA_WEB_BUNDLE_SIGN_KEY || '').trim()
    const requireSigning = Boolean(
      opts.requireSigning === true ||
      process.env.REQUIRE_SIGNING === '1' ||
      String(process.env.REQUIRE_SIGNING || '').toLowerCase() === 'true',
    )
    if (requireSigning && !signKeyPem) {
      throw new Error('AA_WEB_BUNDLE_SIGN_KEY is required when REQUIRE_SIGNING=1')
    }
    if (signKeyPem) {
      const payload = Buffer.from(canonicalManifestPayload(manifest), 'utf8')
      const sig = cryptoSign(null, payload, signKeyPem)
      manifest.signatureAlg = 'ed25519'
      manifest.signature = sig.toString('base64')
    }

    writeFileSync(join(stage, 'web-bundle-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')

    mkdirSync(outDir, { recursive: true })
    const tarballName = 'anywhereai-web-bundle.tar.gz'
    const tarballPath = join(outDir, tarballName)
    const tarArgs = process.platform === 'darwin'
      ? ['--no-xattrs', '--no-mac-metadata', '-czf', tarballPath, '-C', stage, '.']
      : ['-czf', tarballPath, '-C', stage, '.']
    execFileSync('tar', tarArgs, {
      stdio: 'pipe',
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    })

    const sha256 = sha256File(tarballPath)
    const size = statSync(tarballPath).size
    writeFileSync(`${tarballPath}.sha256`, `${sha256}  ${tarballName}\n`, 'utf8')

    const isPrereleaseWeb = webVersion.split('+')[0].includes('-')
    const meta = {
      schemaVersion: 1,
      filename: tarballName,
      webVersion,
      minNativeVersion,
      ...(isPrereleaseWeb ? { prerelease: true } : {}),
      size,
      sha256,
      fileCount: manifest.fileCount,
      signed: Boolean(manifest.signature),
      builtAt: manifest.builtAt,
    }
    writeFileSync(join(outDir, 'anywhereai-web-bundle.meta.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8')

    return { tarballPath, sha256, size, manifest, meta }
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

const isDirectRun =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isDirectRun) {
  const argv = process.argv.slice(2)
  let webDir = ''
  let outDir = ''
  let version = ''
  let minNativeVersion = ''
  let requireSigning = false

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--web-dir' && argv[i + 1]) webDir = argv[++i]
    else if (a === '--out' && argv[i + 1]) outDir = argv[++i]
    else if (a === '--version' && argv[i + 1]) version = argv[++i]
    else if (a === '--min-native-version' && argv[i + 1]) minNativeVersion = argv[++i]
    else if (a === '--require-signing') requireSigning = true
    else if (a === '-h' || a === '--help') {
      console.log('Usage: node ops/build-web-bundle.mjs [--web-dir web/dist] [--version X.Y.Z] [--min-native-version X.Y.Z] [--require-signing] [--out dir]')
      process.exit(0)
    }
  }

  const res = buildWebBundle({
    ...(webDir ? { webDir } : {}),
    ...(outDir ? { outDir } : {}),
    ...(version ? { version } : {}),
    ...(minNativeVersion ? { minNativeVersion } : {}),
    ...(requireSigning ? { requireSigning: true } : {}),
  })
  console.log(JSON.stringify({
    ok: true,
    tarball: res.tarballPath,
    sha256: res.sha256,
    sizeMb: Number((res.size / (1024 * 1024)).toFixed(2)),
    webVersion: res.meta.webVersion,
    minNativeVersion: res.meta.minNativeVersion,
    fileCount: res.meta.fileCount,
    signed: res.meta.signed,
  }))
}
