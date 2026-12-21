/**
 * Zero-dependency SemVer parser & range matcher with prerelease channel gating
 * (`0.2.0` Phase 2A/Phase 5, OPUS-M-P1-5 & OPUS-M-P2-1 in `marketplace-ecosystem.md`).
 *
 * Rules:
 *  - `includePrerelease` is enabled ONLY when the host version itself carries a prerelease
 *    identifier (e.g. `0.2.0-alpha.2` matches `>=0.2.0-0`), while a stable host (`0.2.0`)
 *    or older stable host (`0.1.9`) enforces strict SemVer range matching.
 *  - Normalizes space-separated operators (`>= 1.0.0`), hyphen ranges (`1.0.0 - 1.2.3`),
 *    and x-ranges (`1.2.x`, `1.2.*`) so security revocation ranges never fail open.
 *  - Exports structural `isValidSemverRange` and `isUnboundedOrWildcardRange` guardrails
 *    to defend `revoked.json` against accidental mass-disable rules.
 */

export interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: Array<string | number>
}

const SEMVER_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
const STRICT_SEMVER_NO_V_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
const MAX_SAFE_SEMVER_PART = 999_999_999

export function parseSemver(raw: string): ParsedSemver | null {
  if (typeof raw !== 'string') return null
  const m = SEMVER_RE.exec(raw.trim())
  if (!m) return null
  const major = Number(m[1])
  const minor = Number(m[2])
  const patch = Number(m[3])
  if (
    !Number.isSafeInteger(major) || major > MAX_SAFE_SEMVER_PART
    || !Number.isSafeInteger(minor) || minor > MAX_SAFE_SEMVER_PART
    || !Number.isSafeInteger(patch) || patch > MAX_SAFE_SEMVER_PART
  ) {
    return null
  }
  const prerelease: Array<string | number> = []
  if (m[4]) {
    for (const part of m[4].split('.')) {
      if (!part) return null
      if (/^\d+$/.test(part)) {
        if (part.length > 1 && part.startsWith('0')) return null
        const n = Number(part)
        if (!Number.isSafeInteger(n)) return null
        prerelease.push(n)
      } else {
        prerelease.push(part)
      }
    }
  }
  return { major, minor, patch, prerelease }
}

/** True iff `raw` is a strict SemVer string without leading `v` (used for manifest.version validation). */
export function isStrictSemverVersion(raw: string): boolean {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (trimmed !== raw || !STRICT_SEMVER_NO_V_RE.test(trimmed)) return false
  return parseSemver(trimmed) !== null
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
    // SemVer 2.0.0 §11.4.2: ASCII lexical order (never locale-dependent localeCompare)
    const sa = String(ai)
    const sb = String(bi)
    return sa < sb ? -1 : sa > sb ? 1 : 0
  }
  return 0
}

interface Comparator {
  op: '=' | '>' | '>=' | '<' | '<='
  ver: ParsedSemver
}

function expandToken(tok: string): Comparator[] | null {
  const trimmed = tok.trim()
  if (!trimmed) return null
  if (trimmed === '*' || trimmed === 'x' || trimmed === 'X' || trimmed === '*.x' || trimmed === 'x.x' || trimmed === '*.*' || trimmed === '*.*.*' || trimmed === 'x.x.x') {
    return [{ op: '>=', ver: { major: 0, minor: 0, patch: 0, prerelease: [0] } }]
  }
  // X-ranges like `1.x`, `1.*`, `1.2.x`, `1.2.*`
  const xMajor = /^v?(0|[1-9]\d*)\.[xX*](?:\.[xX*])?$/.exec(trimmed)
  if (xMajor) {
    const maj = Number(xMajor[1])
    if (!Number.isSafeInteger(maj) || maj > MAX_SAFE_SEMVER_PART) return null
    return [
      { op: '>=', ver: { major: maj, minor: 0, patch: 0, prerelease: [] } },
      { op: '<', ver: { major: maj + 1, minor: 0, patch: 0, prerelease: [0] } },
    ]
  }
  const xMinor = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.[xX*]$/.exec(trimmed)
  if (xMinor) {
    const maj = Number(xMinor[1])
    const min = Number(xMinor[2])
    if (!Number.isSafeInteger(maj) || !Number.isSafeInteger(min) || maj > MAX_SAFE_SEMVER_PART || min > MAX_SAFE_SEMVER_PART) return null
    return [
      { op: '>=', ver: { major: maj, minor: min, patch: 0, prerelease: [] } },
      { op: '<', ver: { major: maj, minor: min + 1, patch: 0, prerelease: [0] } },
    ]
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
  const m = /^(>=|<=|>|<|=)?(.+)$/.exec(trimmed)
  if (!m) return null
  const op = (m[1] ?? '=') as Comparator['op']
  const v = parseSemver(m[2]!)
  if (!v) return null
  return [{ op, ver: v }]
}

function parseClauseComparators(rawClause: string): Comparator[] | null {
  const trimmed = rawClause.trim()
  if (!trimmed) return null
  // Support standard SemVer hyphen range `1.0.0 - 1.2.3`
  const hyphen = /^([^\s]+)\s+-\s+([^\s]+)$/.exec(trimmed)
  if (hyphen) {
    const lo = parseSemver(hyphen[1]!)
    const hi = parseSemver(hyphen[2]!)
    if (!lo || !hi) return null
    return [{ op: '>=', ver: lo }, { op: '<=', ver: hi }]
  }
  // Normalize spaces after comparison operators (`>= 1.0.0` -> `>=1.0.0`)
  const normalized = trimmed.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1')
  const tokens = normalized.split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return null
  const comps: Comparator[] = []
  for (const tok of tokens) {
    const expanded = expandToken(tok)
    if (!expanded) return null
    comps.push(...expanded)
  }
  return comps.length > 0 ? comps : null
}

function parseRangeClauses(range: string): Comparator[][] | null {
  if (typeof range !== 'string' || !range.trim()) return null
  const rawClauses = range.split('||')
  if (rawClauses.length === 0) return null
  const out: Comparator[][] = []
  for (const rawClause of rawClauses) {
    const comps = parseClauseComparators(rawClause)
    if (!comps) return null
    out.push(comps)
  }
  return out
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

/** True iff every `||` clause in `range` parses cleanly into valid SemVer comparators. */
export function isValidSemverRange(range: string): boolean {
  return parseRangeClauses(range) !== null
}

/**
 * Structural anti-footgun check for `revoked.json` `disable`/`critical_malware` entries (OPUS-M-P2-1).
 * Returns `true` (forbidden) when `range` is empty, unparseable, contains a wildcard (`*`/`x`),
 * lacks an explicit finite upper bound (`=`, `<`, `<=`, `^`, `~`) on any `||` clause (e.g. `>=0.0.1`,
 * `<1.0.0 || >=1.0.0`), has an absurd upper bound (`major >= 100`), or spans from `0.0.0`/`0.0.1`
 * to a very high version (e.g. `<999.0.0`).
 */
export function isUnboundedOrWildcardRange(range: string): boolean {
  if (typeof range !== 'string' || !range.trim()) return true
  const rawClauses = range.split('||')
  const parsedClauses = parseRangeClauses(range)
  if (!parsedClauses || parsedClauses.length === 0) return true

  for (let i = 0; i < rawClauses.length; i++) {
    const rawClause = rawClauses[i]!.trim()
    // Explicitly reject wildcard tokens anywhere inside a revocation clause
    if (/(?:^|\s|\.)(?:\*|x|X)(?:$|\s|\.)/.test(rawClause) || rawClause === '*' || rawClause === 'x' || rawClause === 'X') {
      return true
    }
    const comps = parsedClauses[i]!
    const upperBounds = comps.filter((c) => c.op === '=' || c.op === '<' || c.op === '<=')
    if (upperBounds.length === 0) {
      // Unbounded open upper range (e.g. `>=0.0.0`, `>=0.0.1`, `>=1.0.0`, `>0.0.0`)
      return true
    }
    // Check tightest upper bound is reasonable (< 100.0.0) so `<999.0.0` / `<=9999.0.0` cannot slip through
    const tightestUpper = upperBounds.reduce((min, c) => (compareSemver(c.ver, min.ver) < 0 ? c : min))
    if (tightestUpper.ver.major >= 100) {
      return true
    }
  }

  // Final holistic sanity check: must never match an arbitrary far-future sentinel version
  if (satisfiesSemverRange('999.0.0', range, { includePrerelease: true })) {
    return true
  }
  return false
}

export function satisfiesSemverRange(
  version: string,
  range: string,
  opts: { includePrerelease?: boolean } = {},
): boolean {
  const parsed = parseSemver(version)
  if (!parsed) return false
  const includePrerelease = opts.includePrerelease === true
  const rawClauses = range.split('||').map((s) => s.trim()).filter(Boolean)
  if (rawClauses.length === 0) return false

  for (const clause of rawClauses) {
    const comps = parseClauseComparators(clause)
    if (!comps || comps.length === 0) continue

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
