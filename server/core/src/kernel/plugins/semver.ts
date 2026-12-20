/**
 * Zero-dependency SemVer parser & range matcher with prerelease channel gating
 * (`0.2.0` Phase 2A, OPUS-M-P1-5 in `marketplace-ecosystem.md` §6).
 *
 * Rules:
 *  - `includePrerelease` is enabled ONLY when the host version itself carries a prerelease
 *    identifier (e.g. `0.2.0-alpha.2` matches `>=0.2.0-0`), while a stable host (`0.2.0`)
 *    or older stable host (`0.1.9`) enforces strict SemVer range matching.
 */

export interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: Array<string | number>
}

const SEMVER_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

export function parseSemver(raw: string): ParsedSemver | null {
  const m = SEMVER_RE.exec(raw.trim())
  if (!m) return null
  const prerelease = m[4]
    ? m[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : []
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease,
  }
}

export function isPrereleaseVersion(raw: string): boolean {
  const parsed = parseSemver(raw)
  return Boolean(parsed && parsed.prerelease.length > 0)
}

export function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  if (a.patch !== b.patch) return a.patch - b.patch
  const aPre = a.prerelease
  const bPre = b.prerelease
  if (aPre.length === 0 && bPre.length === 0) return 0
  if (aPre.length === 0) return 1
  if (bPre.length === 0) return -1
  const len = Math.max(aPre.length, bPre.length)
  for (let i = 0; i < len; i++) {
    const ai = aPre[i]
    const bi = bPre[i]
    if (ai === undefined) return -1
    if (bi === undefined) return 1
    if (ai === bi) continue
    const aNum = typeof ai === 'number'
    const bNum = typeof bi === 'number'
    if (aNum && bNum) return (ai as number) - (bi as number)
    if (aNum) return -1
    if (bNum) return 1
    return String(ai).localeCompare(String(bi))
  }
  return 0
}

interface Comparator {
  op: '=' | '>' | '>=' | '<' | '<='
  ver: ParsedSemver
}

function expandToken(tok: string): Comparator[] | null {
  const trimmed = tok.trim()
  if (!trimmed || trimmed === '*') {
    return [{ op: '>=', ver: { major: 0, minor: 0, patch: 0, prerelease: [] } }]
  }
  if (trimmed.startsWith('^')) {
    const v = parseSemver(trimmed.slice(1))
    if (!v) return null
    const upper: ParsedSemver = v.major > 0
      ? { major: v.major + 1, minor: 0, patch: 0, prerelease: [0] }
      : v.minor > 0
        ? { major: 0, minor: v.minor + 1, patch: 0, prerelease: [0] }
        : { major: 0, minor: 0, patch: v.patch + 1, prerelease: [0] }
    return [{ op: '>=', ver: v }, { op: '<', ver: upper }]
  }
  if (trimmed.startsWith('~')) {
    const v = parseSemver(trimmed.slice(1))
    if (!v) return null
    const upper: ParsedSemver = { major: v.major, minor: v.minor + 1, patch: 0, prerelease: [0] }
    return [{ op: '>=', ver: v }, { op: '<', ver: upper }]
  }
  const m = /^(>=|<=|>|<|=)?\s*(.+)$/.exec(trimmed)
  if (!m) return null
  const op = (m[1] ?? '=') as Comparator['op']
  const v = parseSemver(m[2]!)
  if (!v) return null
  return [{ op, ver: v }]
}

function testComparator(v: ParsedSemver, c: Comparator): boolean {
  const cmp = compareSemver(v, c.ver)
  switch (c.op) {
    case '=': return cmp === 0
    case '>': return cmp > 0
    case '>=': return cmp >= 0
    case '<': return cmp < 0
    case '<=': return cmp <= 0
  }
}

export function satisfiesSemverRange(
  version: string,
  range: string,
  opts: { includePrerelease?: boolean } = {},
): boolean {
  const parsed = parseSemver(version)
  if (!parsed) return false
  const includePrerelease = opts.includePrerelease === true
  const clauses = range.split('||').map((s) => s.trim()).filter(Boolean)
  if (clauses.length === 0) return false

  for (const clause of clauses) {
    const tokens = clause.split(/\s+/).filter(Boolean)
    const comps: Comparator[] = []
    let valid = true
    for (const tok of tokens) {
      const expanded = expandToken(tok)
      if (!expanded) {
        valid = false
        break
      }
      comps.push(...expanded)
    }
    if (!valid || comps.length === 0) continue

    if (!comps.every((c) => testComparator(parsed, c))) continue

    // Standard SemVer prerelease rule when includePrerelease is false:
    // a prerelease host only matches a comparator set if at least one comparator shares its [major, minor, patch]
    // and explicitly specifies a prerelease tag.
    if (parsed.prerelease.length > 0 && !includePrerelease) {
      const hasMatchingTuple = comps.some(
        (c) =>
          c.ver.prerelease.length > 0
          && c.ver.major === parsed.major
          && c.ver.minor === parsed.minor
          && c.ver.patch === parsed.patch,
      )
      if (!hasMatchingTuple) continue
    }
    return true
  }
  return false
}

/**
 * Evaluate `manifest.engines.anywhereai` against the running host version.
 * Automatically enables `includePrerelease: true` ONLY when `hostVersion` itself is a prerelease
 * (e.g. `0.2.0-alpha.2` allows `>=0.2.0-0`, while stable `0.1.9` rejects `>=0.2.0-0`).
 */
export function satisfiesHostEngine(hostVersion: string, engineRange: string | undefined): boolean {
  if (!engineRange || !engineRange.trim()) return true
  return satisfiesSemverRange(hostVersion, engineRange, {
    includePrerelease: isPrereleaseVersion(hostVersion),
  })
}
