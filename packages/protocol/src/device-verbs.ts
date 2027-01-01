/**
 * Strictly typed, six-layer hardened Device Verbs wire contract (`node.device.verb`, `0.2.0` Phase 2B).
 *
 * Security invariant (`design-final.md` §5.2):
 *  - ZERO raw git/shell arguments are ever accepted over the wire.
 *  - Only explicitly whitelisted, strongly-typed Git Verbs are allowed.
 *  - Every ref, branch, relative path, and remote URL is validated at the protocol layer to block
 *    leading `-` option injection, control characters, path traversal (`..`), and embedded credentials.
 *  - OAuth push tokens use `SecretString` and are redacted by `redact()` / never placed in `argv` or `.git/config`.
 */
import { z } from 'zod'
import { looseObject, SecretString } from './common.ts'

export type DeviceVerbScope = 'git.worktree' | 'git.inspect' | 'git.push' | 'workspace.read_meta'

export const GIT_VERB_NAMES = [
  'git.status',
  'git.diff',
  'git.log',
  'git.branches',
  'git.worktree.list',
  'git.worktree.create',
  'git.worktree.remove',
  'git.commit',
  'git.merge',
  'git.push',
  'git.pr.prepare',
] as const

export type GitVerbName = (typeof GIT_VERB_NAMES)[number]

/** Required `device:verbs` permission scope for each typed verb. */
export const DEVICE_VERB_REQUIRED_SCOPE: Readonly<Record<GitVerbName, DeviceVerbScope>> = {
  'git.status': 'git.inspect',
  'git.diff': 'git.inspect',
  'git.log': 'git.inspect',
  'git.branches': 'git.inspect',
  'git.pr.prepare': 'git.inspect',
  'git.worktree.list': 'git.worktree',
  'git.worktree.create': 'git.worktree',
  'git.worktree.remove': 'git.worktree',
  'git.merge': 'git.worktree',
  'git.commit': 'git.push',
  'git.push': 'git.push',
}

export function requiredScopeForDeviceVerb(verb: string): DeviceVerbScope | undefined {
  return (DEVICE_VERB_REQUIRED_SCOPE as Record<string, DeviceVerbScope | undefined>)[verb]
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/

/** Validate a git ref / branch name against option injection and git-check-ref-format hazards. */
export function isSafeGitRef(ref: string): boolean {
  if (!ref || ref.length > 256) return false
  if (CONTROL_CHAR_RE.test(ref) || /\s/.test(ref)) return false
  if (ref.startsWith('-') || ref.startsWith('/') || ref.endsWith('/') || ref.endsWith('.')) return false
  if (ref.includes('..') || ref.includes('@{') || ref.includes('//') || ref.includes('\\')) return false
  if (/[~^:?*[\]]/.test(ref)) return false
  if (ref === '@' || ref.endsWith('.lock')) return false
  const parts = ref.split('/')
  if (parts.some((p) => p === '' || p === '.' || p === '..' || p.startsWith('.') || p.endsWith('.lock'))) return false
  return true
}

/** Validate a relative repo path (for diff/commit pathspecs): no leading `-`, no `..`, not absolute. */
export function isSafeGitRelPath(p: string): boolean {
  if (!p || p.length > 1_024) return false
  if (CONTROL_CHAR_RE.test(p)) return false
  if (p.startsWith('-') || p.startsWith('/') || p.startsWith('\\') || /^[A-Za-z]:/.test(p)) return false
  const segs = p.split(/[\\/]+/)
  if (segs.some((s) => s === '..' || s === '')) return false
  return true
}

/** Validate an absolute local/remote path string (lexical check; DeviceNode still applies `realpath` bounds). */
export function isSafeAbsPathInput(p: string): boolean {
  if (!p || p.length > 4_096) return false
  if (CONTROL_CHAR_RE.test(p)) return false
  if (p.startsWith('-')) return false
  if (p.split(/[\\/]+/).includes('..')) return false
  return p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p)
}

/** Return true if a bare IPv4/IPv6 address or host literal targets loopback, private, link-local, or cloud metadata networks. */
export function isPrivateOrLoopbackHost(rawHost: string): boolean {
  const h = rawHost.trim().toLowerCase().replace(/\.+$/, '')
  if (!h) return true
  if (
    h === 'localhost'
    || h.endsWith('.localhost')
    || h.endsWith('.local')
    || h === 'metadata.google.internal'
    || h.endsWith('.internal')
  ) {
    return true
  }
  // Reject non-standard integer / octal / hex IPv4 encodings (e.g. 2130706433, 0x7f000001, 0177.0.0.1)
  if (/^\d+$/.test(h) || /^0x[0-9a-f]+$/i.test(h)) return true
  const ipv4Parts = h.split('.')
  if (ipv4Parts.length >= 2 && ipv4Parts.length <= 4 && ipv4Parts.every((p) => /^(?:0x[0-9a-f]+|\d+)$/i.test(p))) {
    if (ipv4Parts.length !== 4 || ipv4Parts.some((p) => /^0x/i.test(p) || (p.length > 1 && p.startsWith('0')))) {
      return true
    }
    const octets = ipv4Parts.map((p) => Number(p))
    if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return true
    const [a, b] = octets as [number, number, number, number]
    if (a === 0) return true // 0.0.0.0/8
    if (a === 10) return true // 10.0.0.0/8
    if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 (CGNAT)
    if (a === 127) return true // 127.0.0.0/8
    if (a === 169 && b === 254) return true // 169.254.0.0/16 (link-local / cloud metadata)
    if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12
    if (a === 192 && b === 168) return true // 192.168.0.0/16
    if (a === 192 && b === 0 && (octets[2] === 0 || octets[2] === 2)) return true
    if (a === 198 && (b === 18 || b === 19)) return true
    if (a >= 224) return true // multicast / reserved
    return false
  }
  if (h.includes(':')) {
    if (h.includes('%')) return true // zone ID
    if (h === '::' || h === '::1' || /^0*(?::0*)+:0*1$/.test(h) || /^0*(?::0*)+$/.test(h)) return true
    const mappedV4 = /^(?:::ffff:|0*(?::0*){4}:ffff:|::|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/i.exec(h)
    if (mappedV4?.[1]) return isPrivateOrLoopbackHost(mappedV4[1])
    const mappedHex = /^(?:::ffff:|0*(?::0*){4}:ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(h)
    if (mappedHex?.[1] && mappedHex[2]) {
      const hi = Number.parseInt(mappedHex[1], 16)
      const lo = Number.parseInt(mappedHex[2], 16)
      const ip4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
      return isPrivateOrLoopbackHost(ip4)
    }
    const firstHextet = h.split(':')[0] ?? ''
    if (/^fe[89ab][0-9a-f]$/i.test(firstHextet)) return true // fe80::/10 link-local
    if (/^f[cd][0-9a-f]{2}$/i.test(firstHextet)) return true // fc00::/7 ULA
    if (/^ff[0-9a-f]{2}$/i.test(firstHextet)) return true // ff00::/8 multicast
    if (/^100$/i.test(firstHextet) && /^0*$/.test(h.split(':')[1] ?? '')) return true
    return false
  }
  return false
}

const REMOTE_URL_RE = /^(https?):\/\/([^/?#\s]+)(?:[/?#][^\s]*)?$/i

/** Validate an explicit remote push URL (strictly HTTPS without embedded credentials or SSRF private/loopback hosts). */
export function isSafeGitRemoteUrl(raw: string, opts: { allowLoopbackHttp?: boolean } = {}): boolean {
  if (!raw || raw.length > 2_048 || CONTROL_CHAR_RE.test(raw) || /\s/.test(raw) || raw.startsWith('-') || raw.includes('\\')) return false
  const m = REMOTE_URL_RE.exec(raw)
  if (!m || !m[1] || !m[2]) return false
  const scheme = m[1].toLowerCase()
  const authority = m[2]
  // Reject any embedded username/password (`user@host` or `user:pass@host`)
  if (authority.includes('@')) return false
  let host = authority
  if (host.startsWith('[')) {
    const end = host.indexOf(']')
    if (end === -1) return false
    const portPart = host.slice(end + 1)
    if (portPart) {
      if (!/^:\d{1,5}$/.test(portPart)) return false
      const port = Number(portPart.slice(1))
      if (port < 1 || port > 65_535) return false
    }
    host = host.slice(1, end).toLowerCase()
  } else {
    const colon = host.indexOf(':')
    if (colon !== -1) {
      const portStr = host.slice(colon + 1)
      if (!/^\d{1,5}$/.test(portStr)) return false
      const port = Number(portStr)
      if (port < 1 || port > 65_535) return false
      host = host.slice(0, colon).toLowerCase()
    } else {
      host = host.toLowerCase()
    }
  }
  if (!host || host.includes('%')) return false
  if (scheme === 'http') {
    if (!opts.allowLoopbackHttp) return false
    return host === '127.0.0.1' || host === 'localhost' || host === '::1'
  }
  if (scheme !== 'https') return false
  if (!/^[a-z0-9][a-z0-9._:-]{0,253}$/.test(host)) return false
  if (isPrivateOrLoopbackHost(host)) return false
  return true
}

const SafeAbsPath = z.string().min(1).max(4_096).refine(isSafeAbsPathInput, {
  message: 'path must be an absolute path without leading "-", control chars, or ".."',
})

const SafeGitRef = z.string().min(1).max(256).refine(isSafeGitRef, {
  message: 'invalid git ref or branch name (option injection or forbidden ref syntax rejected)',
})

const SafeGitRelPath = z.string().min(1).max(1_024).refine(isSafeGitRelPath, {
  message: 'invalid relative repository path',
})

const SafeRemoteUrl = z.string().min(8).max(2_048).refine((u) => isSafeGitRemoteUrl(u, { allowLoopbackHttp: true }), {
  message: 'remoteUrl must be an explicit HTTPS URL with no embedded credentials',
})

// ── Per-verb strictly typed parameter schemas ─────────────────────────────────────────────────────

export const GitStatusParamsSchema = z.object({
  verb: z.literal('git.status'),
  repoPath: SafeAbsPath,
}).strict()

export const GitDiffParamsSchema = z.object({
  verb: z.literal('git.diff'),
  repoPath: SafeAbsPath,
  baseRef: SafeGitRef.optional(),
  staged: z.boolean().optional(),
  paths: z.array(SafeGitRelPath).max(200).optional(),
  maxBytes: z.number().int().min(1_024).max(1_048_576).optional(),
}).strict()

export const GitLogParamsSchema = z.object({
  verb: z.literal('git.log'),
  repoPath: SafeAbsPath,
  ref: SafeGitRef.optional(),
  baseRef: SafeGitRef.optional(),
  /** Include all local branches in topological order (`--branches --topo-order`) for DAG branch visualization. */
  allBranches: z.boolean().optional(),
  /** Include per-commit changed file stats (`--numstat`, bounded to 50 files per commit). */
  includeStat: z.boolean().optional(),
  limit: z.number().int().min(1).max(200).optional(),
}).strict()

export const GitBranchesParamsSchema = z.object({
  verb: z.literal('git.branches'),
  repoPath: SafeAbsPath,
  includeRemote: z.boolean().optional(),
}).strict()

export const GitWorktreeListParamsSchema = z.object({
  verb: z.literal('git.worktree.list'),
  repoPath: SafeAbsPath,
}).strict()

export const GitWorktreeCreateParamsSchema = z.object({
  verb: z.literal('git.worktree.create'),
  repoPath: SafeAbsPath,
  worktreePath: SafeAbsPath,
  branchName: SafeGitRef,
  baseRef: SafeGitRef.optional(),
  /** When true, attaches to an existing un-checked-out local branch (e.g. restoring a kept branch) instead of `-b`. */
  existingBranch: z.boolean().optional(),
  /** When true, creates a read-only snapshot via `git stash create` (zero mutation to source repo) and applies it in the new worktree. */
  forkDirty: z.boolean().optional(),
  detach: z.boolean().optional(),
}).strict()

export const GitWorktreeRemoveParamsSchema = z.object({
  verb: z.literal('git.worktree.remove'),
  repoPath: SafeAbsPath,
  worktreePath: SafeAbsPath,
  force: z.boolean().optional(),
  deleteBranch: z.boolean().optional(),
  branchName: SafeGitRef.optional(),
}).strict()

export const GitCommitParamsSchema = z.object({
  verb: z.literal('git.commit'),
  repoPath: SafeAbsPath,
  message: z.string().trim().min(1).max(8_000).refine((s) => !s.includes('\0'), 'commit message must not contain NUL'),
  paths: z.array(SafeGitRelPath).max(200).optional(),
  stageAll: z.boolean().optional(),
  authorName: z.string().trim().min(1).max(120).refine((s) => !CONTROL_CHAR_RE.test(s) && !s.startsWith('-'), 'invalid authorName').optional(),
  authorEmail: z.string().trim().min(3).max(200).refine((s) => !CONTROL_CHAR_RE.test(s) && !s.startsWith('-') && s.includes('@'), 'invalid authorEmail').optional(),
}).strict()

export const GitMergeParamsSchema = z.object({
  verb: z.literal('git.merge'),
  repoPath: SafeAbsPath,
  sourceBranch: SafeGitRef,
  targetBranch: SafeGitRef.optional(),
  noFf: z.boolean().optional(),
  message: z.string().trim().min(1).max(2_000).refine((s) => !s.includes('\0') && !CONTROL_CHAR_RE.test(s), 'invalid merge message').optional(),
  authorName: z.string().trim().min(1).max(120).refine((s) => !CONTROL_CHAR_RE.test(s) && !s.startsWith('-'), 'invalid authorName').optional(),
  authorEmail: z.string().trim().min(3).max(200).refine((s) => !CONTROL_CHAR_RE.test(s) && !s.startsWith('-') && s.includes('@'), 'invalid authorEmail').optional(),
}).strict()

export const GitPushParamsSchema = z.object({
  verb: z.literal('git.push'),
  repoPath: SafeAbsPath,
  remoteUrl: SafeRemoteUrl,
  branchName: SafeGitRef,
  remoteBranch: SafeGitRef.optional(),
  setUpstream: z.boolean().optional(),
  oauthUsername: z.string().trim().min(1).max(120).refine((s) => !CONTROL_CHAR_RE.test(s), 'invalid oauthUsername').optional(),
  oauthToken: SecretString.refine((s) => !CONTROL_CHAR_RE.test(s), 'oauthToken must not contain control characters').optional(),
}).strict()

export const GitPrPrepareParamsSchema = z.object({
  verb: z.literal('git.pr.prepare'),
  repoPath: SafeAbsPath,
  baseRef: SafeGitRef,
  headBranch: SafeGitRef.optional(),
  maxDiffBytes: z.number().int().min(1_024).max(1_048_576).optional(),
}).strict()

export const DeviceVerbParamsSchema = z.discriminatedUnion('verb', [
  GitStatusParamsSchema,
  GitDiffParamsSchema,
  GitLogParamsSchema,
  GitBranchesParamsSchema,
  GitWorktreeListParamsSchema,
  GitWorktreeCreateParamsSchema,
  GitWorktreeRemoveParamsSchema,
  GitCommitParamsSchema,
  GitMergeParamsSchema,
  GitPushParamsSchema,
  GitPrPrepareParamsSchema,
])

export type DeviceVerbParams = z.infer<typeof DeviceVerbParamsSchema>

// ── Typed Result Schemas ──────────────────────────────────────────────────────────────────────────

export const GitStatusFileSchema = looseObject({
  path: z.string(),
  indexStatus: z.string(),
  worktreeStatus: z.string(),
  origPath: z.string().optional(),
})

export const GitStatusResultSchema = looseObject({
  verb: z.literal('git.status'),
  repoRoot: z.string(),
  gitCommonDir: z.string(),
  gitVersion: z.string(),
  branch: z.string().nullable(),
  headSha: z.string().nullable(),
  upstream: z.string().nullable().optional(),
  ahead: z.number().int().min(0),
  behind: z.number().int().min(0),
  dirty: z.boolean(),
  files: z.array(GitStatusFileSchema),
})

export const GitDiffResultSchema = looseObject({
  verb: z.literal('git.diff'),
  repoRoot: z.string(),
  diff: z.string(),
  stat: z.string(),
  truncated: z.boolean(),
  bytes: z.number().int().min(0),
})

export const GitLogFileStatSchema = looseObject({
  path: z.string(),
  added: z.number().int().min(0),
  removed: z.number().int().min(0),
})

export const GitLogEntrySchema = looseObject({
  sha: z.string(),
  shortSha: z.string(),
  subject: z.string(),
  authorName: z.string(),
  authorEmail: z.string(),
  authoredAt: z.string(),
  parents: z.array(z.string()).optional(),
  refs: z.array(z.string()).optional(),
  files: z.array(GitLogFileStatSchema).optional(),
})

export const GitLogResultSchema = looseObject({
  verb: z.literal('git.log'),
  repoRoot: z.string(),
  commits: z.array(GitLogEntrySchema),
})

export const GitBranchEntrySchema = looseObject({
  name: z.string(),
  current: z.boolean(),
  remote: z.boolean(),
  headSha: z.string(),
  upstream: z.string().nullable().optional(),
})

export const GitBranchesResultSchema = looseObject({
  verb: z.literal('git.branches'),
  repoRoot: z.string(),
  currentBranch: z.string().nullable(),
  branches: z.array(GitBranchEntrySchema),
})

export const GitWorktreeEntrySchema = looseObject({
  path: z.string(),
  headSha: z.string().nullable(),
  branch: z.string().nullable(),
  bare: z.boolean(),
  detached: z.boolean(),
  locked: z.boolean(),
  prunable: z.boolean(),
})

export const GitWorktreeListResultSchema = looseObject({
  verb: z.literal('git.worktree.list'),
  repoRoot: z.string(),
  gitCommonDir: z.string(),
  worktrees: z.array(GitWorktreeEntrySchema),
})

export const GitWorktreeCreateResultSchema = looseObject({
  verb: z.literal('git.worktree.create'),
  repoRoot: z.string(),
  gitCommonDir: z.string(),
  worktreePath: z.string(),
  branchName: z.string(),
  baseRef: z.string(),
  headSha: z.string().nullable(),
  dirtyForkStashSha: z.string().nullable().optional(),
  dirtyApplied: z.boolean(),
})

export const GitWorktreeRemoveResultSchema = looseObject({
  verb: z.literal('git.worktree.remove'),
  repoRoot: z.string(),
  worktreePath: z.string(),
  removed: z.boolean(),
  branchDeleted: z.boolean(),
})

export const GitCommitResultSchema = looseObject({
  verb: z.literal('git.commit'),
  repoRoot: z.string(),
  branch: z.string().nullable(),
  commitSha: z.string(),
  summary: z.string(),
})

export const GitMergeResultSchema = looseObject({
  verb: z.literal('git.merge'),
  repoRoot: z.string(),
  sourceBranch: z.string(),
  targetBranch: z.string(),
  mergeCommitSha: z.string(),
  merged: z.boolean(),
  summary: z.string(),
})

export const GitPushResultSchema = looseObject({
  verb: z.literal('git.push'),
  repoRoot: z.string(),
  branchName: z.string(),
  remoteBranch: z.string(),
  pushed: z.boolean(),
  summary: z.string(),
})

export const GitPrPrepareResultSchema = looseObject({
  verb: z.literal('git.pr.prepare'),
  repoRoot: z.string(),
  baseRef: z.string(),
  headBranch: z.string(),
  headSha: z.string(),
  ahead: z.number().int().min(0),
  behind: z.number().int().min(0),
  dirty: z.boolean(),
  commits: z.array(GitLogEntrySchema),
  stat: z.string(),
  diff: z.string(),
  diffTruncated: z.boolean(),
})

export const DeviceVerbResultSchema = z.discriminatedUnion('verb', [
  GitStatusResultSchema,
  GitDiffResultSchema,
  GitLogResultSchema,
  GitBranchesResultSchema,
  GitWorktreeListResultSchema,
  GitWorktreeCreateResultSchema,
  GitWorktreeRemoveResultSchema,
  GitCommitResultSchema,
  GitMergeResultSchema,
  GitPushResultSchema,
  GitPrPrepareResultSchema,
])

export type DeviceVerbResult = z.infer<typeof DeviceVerbResultSchema>
export type DeviceVerbResultOf<V extends GitVerbName> = Extract<DeviceVerbResult, { verb: V }>
