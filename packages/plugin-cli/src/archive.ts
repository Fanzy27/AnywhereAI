/**
 * Deterministic `.aaplug` (`.tar.gz`) packer for `@anywhereai/plugin-cli`.
 * 1:1 parity with Core `server/core/src/kernel/plugins/archive.ts`:
 *  - Zero symlinks, no `.git/` (case-insensitive), no path traversal, no colons/BiDi/trailing dots,
 *    no case/Unicode NFC collisions, no file-vs-directory collisions, path <= 512 chars.
 *  - Bounded file count (<= 2,000), single file <= 50 MiB, total unpacked <= 100 MiB,
 *    compressed archive <= 50 MiB, decompression ratio <= 100:1 on > 1 MiB payloads.
 *  - UTF-8 byte-length USTAR/PAX headers (`PaxHeaders/entry-<idx>`), canonical `realpathSync`
 *    self-exclusion (prevents macOS `/tmp` -> `/private/tmp` self-packing), deterministic mtime=0.
 *  - Self-contained runtime dependency vendoring: automatically inspects compiled `.js`/`.mjs`/`.cjs`
 *    files for bare npm imports and vendors minimal runtime files (regular JS/JSON only; zero symlinks,
 *    zero `.map`/`.d.ts`/`src/`/`test/`) under `node_modules/<pkg>/` so extracted `.aaplug` sidecars
 *    run out-of-the-box in isolated Core directories without `NODE_PATH` or network access.
 */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { dirname, join, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { ProtocolError } from '@anywhereai/protocol'

export const MAX_PACK_FILES = 2_000
export const MAX_PACK_BYTES = 100 * 1024 * 1024
export const MAX_PACK_SINGLE_FILE_BYTES = 50 * 1024 * 1024
export const MAX_PACK_ARCHIVE_BYTES = 50 * 1024 * 1024
export const MAX_PACK_DECOMPRESSION_RATIO = 100
const RATIO_CHECK_MIN_BYTES = 1 * 1024 * 1024
const BIDI_OR_CONTROL_RE = /[\x00-\x1f\x7f\\\u200e\u200f\u202a-\u202e\u2066-\u2069]/

const VENDOR_SKIP_DIRS = new Set([
  '.git',
  '.github',
  '.vscode',
  '.bin',
  'node_modules',
  'src',
  'test',
  'tests',
  '__tests__',
  'docs',
  'doc',
  'examples',
  'example',
  'benchmarks',
  'coverage',
])

const BARE_SPECIFIER_RE =
  /(?:(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\))/g

export interface PackResult {
  outPath: string
  archiveSha256: string
  manifestSha256: string
  fileCount: number
  totalBytes: number
  archiveBytes: number
  vendoredPackages?: string[] | undefined
  sumsPath?: string | undefined
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function foldCasePath(p: string): string {
  return p.normalize('NFC').toLowerCase()
}

function resolveCanonicalOutputPath(p: string): string {
  const abs = resolve(p)
  let cur = abs
  const tail: string[] = []
  while (!existsSync(cur)) {
    const parent = dirname(cur)
    if (parent === cur) break
    tail.unshift(cur.slice(parent.length).replace(/^[/\\]+/, ''))
    cur = parent
  }
  const realBase = existsSync(cur) ? realpathSync(cur) : cur
  return tail.length > 0 ? join(realBase, ...tail) : realBase
}

export function normalizeSafeRelPath(rawPath: string): string {
  if (!rawPath || BIDI_OR_CONTROL_RE.test(rawPath) || rawPath.startsWith('/')) {
    throw new ProtocolError('E_FORBIDDEN', `unsafe path rejected during pack: "${rawPath}"`)
  }
  let clean = rawPath
  while (clean.startsWith('./')) clean = clean.slice(2)
  clean = clean.replace(/\/+$/, '')
  if (!clean || clean === '.' || clean.includes(':') || clean.startsWith('/')) {
    throw new ProtocolError('E_FORBIDDEN', `unsafe path rejected during pack: "${rawPath}"`)
  }
  const segs = clean.split('/')
  for (const s of segs) {
    if (!s || s === '.' || s === '..' || s.toLowerCase() === '.git' || /[. ]$/.test(s)) {
      throw new ProtocolError('E_FORBIDDEN', `path traversal or forbidden segment rejected during pack: "${rawPath}"`)
    }
  }
  const normalized = posix.normalize(segs.join('/'))
  if (!normalized || normalized === '.' || normalized.startsWith('..') || normalized.startsWith('/')) {
    throw new ProtocolError('E_FORBIDDEN', `path escaped root during pack: "${rawPath}"`)
  }
  if (normalized.length > 512) {
    throw new ProtocolError('E_VALIDATION', `archive entry path exceeds 512 characters: "${normalized.slice(0, 64)}"`)
  }
  return normalized
}

function extractBarePackageName(specifier: string): string | null {
  const s = specifier.trim()
  if (!s || s.startsWith('.') || s.startsWith('/') || s.startsWith('#') || s.startsWith('node:') || s.includes(':')) {
    return null
  }
  if (isBuiltin(s)) return null
  if (s.startsWith('@')) {
    const parts = s.split('/')
    if (parts.length < 2 || !parts[0] || !parts[1]) return null
    return `${parts[0]}/${parts[1]}`
  }
  return s.split('/')[0] || null
}

function scanBarePackagesFromJs(sourceText: string): Set<string> {
  const found = new Set<string>()
  BARE_SPECIFIER_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = BARE_SPECIFIER_RE.exec(sourceText)) !== null) {
    const raw = m[1] ?? m[2]
    if (!raw) continue
    const pkg = extractBarePackageName(raw)
    if (pkg) found.add(pkg)
  }
  return found
}

function findInstalledPackageDir(pkgName: string, searchRoots: readonly string[]): string | null {
  const pkgParts = pkgName.split('/')
  for (const base of searchRoots) {
    let cur = resolve(base)
    while (true) {
      const candidate = join(cur, 'node_modules', ...pkgParts)
      if (existsSync(join(candidate, 'package.json'))) {
        try {
          return realpathSync(candidate)
        } catch {
          return candidate
        }
      }
      const parent = dirname(cur)
      if (parent === cur) break
      cur = parent
    }
  }
  return null
}

function shouldIncludeVendoredFile(relPath: string, fileName: string): boolean {
  if (fileName === 'package.json') return true
  if (fileName.endsWith('.d.ts') || fileName.endsWith('.d.mts') || fileName.endsWith('.d.cts')) return false
  if (fileName.endsWith('.map') || fileName.endsWith('.ts') || fileName.endsWith('.tsx')) return false
  if (fileName.startsWith('tsconfig') && fileName.endsWith('.json')) return false
  if (fileName.endsWith('.js') || fileName.endsWith('.mjs') || fileName.endsWith('.cjs')) return true
  // Keep runtime JSON data files (excluding hidden/config files)
  if (fileName.endsWith('.json') && !fileName.startsWith('.') && !relPath.startsWith('.')) return true
  return false
}

function writeTarOctal(buf: Buffer, offset: number, length: number, value: number): void {
  const oct = Math.max(0, Math.trunc(value)).toString(8)
  const padded = oct.padStart(length - 1, '0').slice(-(length - 1))
  buf.write(padded, offset, length - 1, 'ascii')
  buf[offset + length - 1] = 0
}

function truncateUtf8Bytes(str: string, maxBytes: number): string {
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str
  let out = ''
  let bytes = 0
  for (const ch of str) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (bytes + chBytes > maxBytes) break
    out += ch
    bytes += chBytes
  }
  return out
}

function buildTarHeader(entryPath: string, size: number, mode: number, typeFlag: '0' | 'x'): Buffer {
  const header = Buffer.alloc(512, 0)
  let name = entryPath
  let prefix = ''
  if (Buffer.byteLength(entryPath, 'utf8') > 100) {
    let splitIdx = -1
    for (let i = entryPath.lastIndexOf('/'); i > 0; i = entryPath.lastIndexOf('/', i - 1)) {
      const pfx = entryPath.slice(0, i)
      const nm = entryPath.slice(i + 1)
      if (Buffer.byteLength(pfx, 'utf8') <= 155 && Buffer.byteLength(nm, 'utf8') <= 100) {
        splitIdx = i
        break
      }
    }
    if (splitIdx > 0) {
      prefix = entryPath.slice(0, splitIdx)
      name = entryPath.slice(splitIdx + 1)
    } else {
      name = truncateUtf8Bytes(entryPath, 100)
    }
  }
  const nameBytes = Buffer.from(name, 'utf8')
  nameBytes.copy(header, 0, 0, Math.min(100, nameBytes.byteLength))
  writeTarOctal(header, 100, 8, mode & 0o777)
  writeTarOctal(header, 108, 8, 0)
  writeTarOctal(header, 116, 8, 0)
  writeTarOctal(header, 124, 12, size)
  writeTarOctal(header, 136, 12, 0) // deterministic mtime=0
  header.fill(32, 148, 156)
  header[156] = typeFlag.charCodeAt(0)
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  if (prefix) {
    const pfxBytes = Buffer.from(prefix, 'utf8')
    pfxBytes.copy(header, 345, 0, Math.min(155, pfxBytes.byteLength))
  }
  let sum = 0
  for (let i = 0; i < 512; i++) sum += header[i]!
  header.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii')
  header[154] = 0
  header[155] = 32
  return header
}

function encodePaxPathHeader(entryPath: string, seqIndex: number): Buffer[] {
  const suffix = ` path=${entryPath}\n`
  let totalLen = Buffer.byteLength(suffix, 'utf8') + 1
  while (true) {
    const rec = `${totalLen}${suffix}`
    const actual = Buffer.byteLength(rec, 'utf8')
    if (actual === totalLen) {
      const payload = Buffer.from(rec, 'utf8')
      const hdr = buildTarHeader(`PaxHeaders/entry-${seqIndex}`, payload.byteLength, 0o644, 'x')
      const pad = (512 - (payload.byteLength % 512)) % 512
      return pad > 0 ? [hdr, payload, Buffer.alloc(pad, 0)] : [hdr, payload]
    }
    totalLen = actual
  }
}

export function packDeterministicArchive(
  sourceDir: string,
  outPath: string,
  opts: {
    sumsPath?: string | undefined
    excludeDirs?: readonly string[] | undefined
    vendorRuntimeDeps?: boolean | undefined
  } = {},
): PackResult {
  const absRoot = realpathSync(resolve(sourceDir))
  const absOut = resolve(outPath)
  const canonOut = resolveCanonicalOutputPath(outPath)
  const canonSums = opts.sumsPath ? resolveCanonicalOutputPath(opts.sumsPath) : null
  const exclude = new Set(opts.excludeDirs ?? ['.git', '.DS_Store', 'node_modules', 'test', 'tests'])
  const collected: Array<{ path: string; data: Buffer; mode: number }> = []
  const seenFolded = new Set<string>()
  const seenDirs = new Set<string>()
  let totalBytes = 0

  const addCollectedFile = (relPosix: string, data: Buffer, mode: number): void => {
    const safePath = normalizeSafeRelPath(relPosix)
    const folded = foldCasePath(safePath)
    if (seenFolded.has(folded) || seenDirs.has(folded)) {
      throw new ProtocolError('E_FORBIDDEN', `case/Unicode or file-directory collision during pack: "${safePath}"`)
    }
    // Register ancestor directories so later files cannot collide with them
    const parts = safePath.split('/')
    for (let i = 1; i < parts.length; i++) {
      const dirFolded = foldCasePath(parts.slice(0, i).join('/'))
      if (seenFolded.has(dirFolded)) {
        throw new ProtocolError('E_FORBIDDEN', `case/Unicode or file-directory collision during pack: "${safePath}"`)
      }
      seenDirs.add(dirFolded)
    }
    seenFolded.add(folded)
    if (data.byteLength > MAX_PACK_SINGLE_FILE_BYTES) {
      throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `file "${safePath}" exceeds single-file limit of ${MAX_PACK_SINGLE_FILE_BYTES} bytes`)
    }
    totalBytes += data.byteLength
    if (totalBytes > MAX_PACK_BYTES) {
      throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `plugin contents exceed ${MAX_PACK_BYTES} bytes`)
    }
    if (collected.length >= MAX_PACK_FILES) {
      throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `plugin contents exceed ${MAX_PACK_FILES} files`)
    }
    collected.push({ path: safePath, data, mode })
  }

  const walk = (dir: string, relPrefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      if (
        exclude.has(name)
        || name === '.DS_Store'
        || name.endsWith('.aaplug')
        || name.endsWith('.aaplug.sig')
        || name === 'SHA256SUMS.txt'
      ) {
        continue
      }
      const full = join(dir, name)
      const canonFull = resolve(full)
      if (canonFull === canonOut || canonFull === absOut || (canonSums && canonFull === canonSums)) continue
      const lst = lstatSync(full)
      if (lst.isSymbolicLink()) {
        throw new ProtocolError('E_FORBIDDEN', `symlinks are forbidden when packing .aaplug: "${join(relPrefix, name)}"`)
      }
      const relPosix = relPrefix ? `${relPrefix}/${name}` : name
      if (lst.isDirectory()) {
        const safeDir = normalizeSafeRelPath(relPosix)
        seenDirs.add(foldCasePath(safeDir))
        walk(full, relPosix)
      } else if (lst.isFile()) {
        addCollectedFile(relPosix, readFileSync(full), (lst.mode & 0o111) !== 0 ? 0o755 : 0o644)
      }
    }
  }

  walk(absRoot, '')

  // Auto-vendor minimal runtime npm dependencies referenced by compiled JS/MJS/CJS entrypoints
  // so extracted `.aaplug` sidecars run out-of-the-box without external `NODE_PATH`.
  const vendoredPackages: string[] = []
  if (opts.vendorRuntimeDeps !== false) {
    const cliPackageRoot = dirname(fileURLToPath(import.meta.url))
    const searchRoots = [absRoot, cliPackageRoot]
    const queue: string[] = []
    const queued = new Set<string>()
    for (const item of collected) {
      if (item.path.endsWith('.js') || item.path.endsWith('.mjs') || item.path.endsWith('.cjs')) {
        for (const pkg of scanBarePackagesFromJs(item.data.toString('utf8'))) {
          if (!queued.has(pkg)) {
            queued.add(pkg)
            queue.push(pkg)
          }
        }
      }
    }

    const walkVendorPkg = (pkgDir: string, archivePrefix: string, relInside: string): void => {
      for (const name of readdirSync(pkgDir).sort()) {
        if (VENDOR_SKIP_DIRS.has(name) || name === '.DS_Store') continue
        const full = join(pkgDir, name)
        const lst = lstatSync(full)
        if (lst.isSymbolicLink()) continue // never pack symlinks into .aaplug
        const nextInside = relInside ? `${relInside}/${name}` : name
        const nextArchive = `${archivePrefix}/${name}`
        if (lst.isDirectory()) {
          walkVendorPkg(full, nextArchive, nextInside)
        } else if (lst.isFile() && shouldIncludeVendoredFile(nextInside, name)) {
          const data = readFileSync(full)
          addCollectedFile(nextArchive, data, 0o644)
          if (name.endsWith('.js') || name.endsWith('.mjs') || name.endsWith('.cjs')) {
            for (const dep of scanBarePackagesFromJs(data.toString('utf8'))) {
              if (!queued.has(dep)) {
                queued.add(dep)
                queue.push(dep)
              }
            }
          }
        }
      }
    }

    while (queue.length > 0) {
      const pkgName = queue.shift()!
      const pkgRealDir = findInstalledPackageDir(pkgName, searchRoots)
      if (!pkgRealDir) continue
      vendoredPackages.push(pkgName)
      const pkgJsonPath = join(pkgRealDir, 'package.json')
      try {
        const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { dependencies?: Record<string, unknown> }
        if (pkgJson.dependencies && typeof pkgJson.dependencies === 'object') {
          for (const depName of Object.keys(pkgJson.dependencies)) {
            if (!queued.has(depName)) {
              queued.add(depName)
              queue.push(depName)
            }
          }
        }
      } catch { /* ignore malformed dependency package.json */ }
      walkVendorPkg(pkgRealDir, `node_modules/${pkgName}`, '')
    }
    vendoredPackages.sort()
  }

  collected.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const manifestEntry = collected.find((e) => e.path === 'manifest.json')
  if (!manifestEntry) {
    throw new ProtocolError('E_VALIDATION', 'manifest.json is required at the plugin root directory')
  }

  const parts: Buffer[] = []
  let idx = 0
  for (const item of collected) {
    if (Buffer.byteLength(item.path, 'utf8') > 100) {
      parts.push(...encodePaxPathHeader(item.path, idx))
    }
    parts.push(buildTarHeader(item.path, item.data.byteLength, item.mode, '0'))
    parts.push(item.data)
    const rem = item.data.byteLength % 512
    if (rem > 0) parts.push(Buffer.alloc(512 - rem, 0))
    idx++
  }
  parts.push(Buffer.alloc(1024, 0))
  const tarBuf = Buffer.concat(parts)
  const gz = gzipSync(tarBuf, { level: 9 })
  if (gz.byteLength >= 10) {
    gz[4] = 0
    gz[5] = 0
    gz[6] = 0
    gz[7] = 0
    gz[9] = 3
  }
  if (gz.byteLength > MAX_PACK_ARCHIVE_BYTES) {
    throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `packed archive exceeds maximum size of ${MAX_PACK_ARCHIVE_BYTES} bytes`)
  }
  if (tarBuf.byteLength >= RATIO_CHECK_MIN_BYTES && tarBuf.byteLength / Math.max(1, gz.byteLength) > MAX_PACK_DECOMPRESSION_RATIO) {
    throw new ProtocolError('E_FORBIDDEN', `packed archive exceeds Core decompression ratio threshold (${MAX_PACK_DECOMPRESSION_RATIO}:1)`)
  }

  mkdirSync(dirname(absOut), { recursive: true })
  writeFileSync(absOut, gz)
  const archiveSha256 = sha256Hex(gz)
  const manifestSha256 = sha256Hex(manifestEntry.data)

  let sumsPath: string | undefined
  if (opts.sumsPath) {
    sumsPath = resolve(opts.sumsPath)
    mkdirSync(dirname(sumsPath), { recursive: true })
    const fileName = posix.basename(absOut.replace(/\\/g, '/'))
    writeFileSync(sumsPath, `${archiveSha256}  ${fileName}\n${manifestSha256}  manifest.json\n`, 'utf8')
  }

  return {
    outPath: absOut,
    archiveSha256,
    manifestSha256,
    fileCount: collected.length,
    totalBytes,
    archiveBytes: gz.byteLength,
    ...(vendoredPackages.length > 0 ? { vendoredPackages } : {}),
    ...(sumsPath ? { sumsPath } : {}),
  }
}
