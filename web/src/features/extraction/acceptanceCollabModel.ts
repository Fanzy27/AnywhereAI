/**
 * Pure domain & view-model helpers for v4 Acceptance Card & Deliverable UX:
 *  - Promotes Bot-selected Markdown deliverable docs out of the top `linkedCount` context drawer
 *    into the primary Deliverables ("交付产物") strip alongside HTML / files / links / images.
 *  - Normalizes compact code-change `diffSnapshot` evidence (files changed, +X/-Y, test output).
 *  - Computes Vault target paths & snapshot Markdown bodies for "Sync to Docs" (independent copy; never deletes local files).
 *  - Implements two-level rework liveness classification (2-3m dispatch failure vs 5m silence stall),
 *    `drafting`, `paused_by_human`, and 90s fallback notice helpers.
 *  - Collects reminder keys for 0ms cross-surface red-dot clearing.
 *
 * Zero React/DOM dependencies so unit tests exercise every rule directly under `node --test`.
 */
import type {
  Acceptance,
  AcceptanceDocLink,
  AcceptanceFileLink,
} from '../../lib/api/extraction'

/** Normalized code-change real evidence snapshot for offline/mobile review (v4 §D). */
export interface NormalizedDiffFileStat {
  path: string
  additions?: number
  deletions?: number
  status?: string
}

export interface NormalizedDiffSnapshot {
  filesChanged: number
  additions: number
  deletions: number
  files: NormalizedDiffFileStat[]
  diffStat?: string
  testCommand?: string
  testPassed?: boolean
  testOutput?: string
  truncated?: boolean
}

export interface PartitionedAcceptanceDocs {
  /** Interactive HTML docs rendered in the primary Deliverables strip. */
  htmlDocs: AcceptanceDocLink[]
  /** Bot-selected Markdown deliverable docs promoted into the primary Deliverables strip. */
  deliverableMarkdownDocs: AcceptanceDocLink[]
  /** Project index / context-only docs kept in the top `linkedCount` context drawer. */
  contextDocs: AcceptanceDocLink[]
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

export function normalizeDocPathClean(raw: string | undefined | null): string {
  if (!raw) return ''
  return raw.trim().replace(/^\/+|\/+$/g, '').replace(/\.md$/i, '')
}

export function isHtmlPathLike(path: string): boolean {
  const clean = path.split(/[?#]/)[0] ?? path
  return /\.html?$/i.test(clean.trim())
}

/**
 * True when a Vault doc path is a project index/meta/config/log anchor rather than a specific deliverable document.
 * Such anchor docs remain in the top context drawer; all other Bot-selected docs are promoted to Deliverables.
 */
export function isProjectAnchorDocPath(
  docPath: string,
  opts: { projectDocPath?: string | null; projectSlug?: string | null },
): boolean {
  const clean = normalizeDocPathClean(docPath).toLowerCase()
  if (!clean) return true
  const projDoc = normalizeDocPathClean(opts.projectDocPath).toLowerCase()
  if (projDoc && clean === projDoc) return true
  const slug = (opts.projectSlug ?? '').trim().toLowerCase()
  if (slug) {
    if (
      clean === `projects/${slug}`
      || clean === `projects/${slug}/index`
      || clean === `projects/${slug}/config`
      || clean === `projects/${slug}/log`
    ) {
      return true
    }
  }
  // Generic project index / config / log paths are context anchors, never report deliverables.
  if (/^projects\/[^/]+\/(?:index|config|log)$/.test(clean)) return true
  return false
}

/**
 * Partition `acceptance.docs` into:
 *  - `htmlDocs`: HTML interactive deliverables (primary Deliverables strip)
 *  - `deliverableMarkdownDocs`: non-project-index Markdown deliverables (PROMOTED into primary Deliverables strip!)
 *  - `contextDocs`: project-index/fallback context links (kept in top `linkedCount` context drawer, never duplicating deliverables)
 */
export function partitionAcceptanceDocs(
  docs: readonly AcceptanceDocLink[] | undefined,
  opts: {
    projectDocPath?: string | null
    projectSlug?: string | null
    projectName?: string | null
  } = {},
): PartitionedAcceptanceDocs {
  const htmlDocs: AcceptanceDocLink[] = []
  const deliverableMarkdownDocs: AcceptanceDocLink[] = []
  const contextDocs: AcceptanceDocLink[] = []
  const seenContext = new Set<string>()

  for (const d of docs ?? []) {
    const clean = normalizeDocPathClean(d.path)
    if (!clean) continue
    if (isHtmlPathLike(clean)) {
      htmlDocs.push(d)
    } else if (isProjectAnchorDocPath(clean, opts)) {
      if (!seenContext.has(clean)) {
        seenContext.add(clean)
        contextDocs.push(d)
      }
    } else {
      deliverableMarkdownDocs.push(d)
    }
  }

  const fallbackDoc = normalizeDocPathClean(opts.projectDocPath)
  if (contextDocs.length === 0 && fallbackDoc && !seenContext.has(fallbackDoc)) {
    contextDocs.push({
      path: fallbackDoc,
      ...(opts.projectName ? { title: opts.projectName } : {}),
    })
  }

  return { htmlDocs, deliverableMarkdownDocs, contextDocs }
}

/** Parse/normalize `acceptance.diffSnapshot` tolerating both camelCase and snake_case backend fields. */
export function normalizeDiffSnapshot(raw: unknown): NormalizedDiffSnapshot | null {
  if (!isObj(raw)) return null
  const rawFiles = Array.isArray(raw.files) ? raw.files : []
  const files: NormalizedDiffFileStat[] = []
  for (const item of rawFiles) {
    if (typeof item === 'string' && item.trim()) {
      files.push({ path: item.trim() })
      continue
    }
    if (!isObj(item)) continue
    const path = str(item.path) ?? str(item.file)
    if (!path) continue
    const additions = num(item.additions) ?? num(item.insertions) ?? num(item.added)
    const deletions = num(item.deletions) ?? num(item.removed)
    const status = str(item.status)
    files.push({
      path,
      ...(additions !== undefined ? { additions: Math.max(0, Math.trunc(additions)) } : {}),
      ...(deletions !== undefined ? { deletions: Math.max(0, Math.trunc(deletions)) } : {}),
      ...(status ? { status } : {}),
    })
  }

  const filesChanged =
    num(raw.filesChanged)
    ?? num(raw.files_changed)
    ?? num(raw.fileCount)
    ?? num(raw.file_count)
    ?? files.length
  const additions =
    num(raw.additions)
    ?? num(raw.insertions)
    ?? files.reduce((sum, f) => sum + (f.additions ?? 0), 0)
  const deletions =
    num(raw.deletions)
    ?? files.reduce((sum, f) => sum + (f.deletions ?? 0), 0)

  const diffStat = str(raw.diffSummary) ?? str(raw.diff_summary) ?? str(raw.diffStat) ?? str(raw.diff_stat) ?? str(raw.stat)
  const testCommand = str(raw.testCommand) ?? str(raw.test_command)
  const testOutput = str(raw.testOutput) ?? str(raw.test_output) ?? str(raw.testsOutput)
  const rawPassed = raw.testPassed ?? raw.test_passed
  const testPassed = typeof rawPassed === 'boolean' ? rawPassed : undefined
  const truncated = raw.truncated === true

  if (filesChanged <= 0 && additions <= 0 && deletions <= 0 && !diffStat && !testOutput && files.length === 0) {
    return null
  }

  return {
    filesChanged: Math.max(0, Math.trunc(filesChanged)),
    additions: Math.max(0, Math.trunc(additions)),
    deletions: Math.max(0, Math.trunc(deletions)),
    files,
    ...(diffStat ? { diffStat } : {}),
    ...(testCommand ? { testCommand } : {}),
    ...(testPassed !== undefined ? { testPassed } : {}),
    ...(testOutput ? { testOutput } : {}),
    ...(truncated ? { truncated } : {}),
  }
}

/** Build a safe Vault slug segment from a workspace filename. */
export function sanitizeVaultFilenameSegment(rawName: string): string {
  const base = rawName.split(/[\\/]/).pop() ?? rawName
  const stem = base.replace(/\.[^.]+$/, '') || base
  const clean = stem
    .trim()
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
  return clean || 'deliverable'
}

/**
 * Compute default Vault doc path when saving a workspace deliverable snapshot to Docs (v4 §D):
 * default target `projects/<slug>/<stem>` when project slug is known, else `notes/<stem>`.
 */
export function buildSyncToDocsTarget(
  file: Pick<AcceptanceFileLink, 'path' | 'name' | 'title'>,
  opts: { projectSlug?: string | null; projectDocPath?: string | null } = {},
): { docPath: string; title: string; isMarkdownSource: boolean } {
  const rawPath = file.path || file.name || file.title || 'deliverable.md'
  const base = rawPath.split(/[\\/]/).pop() ?? rawPath
  const isMarkdownSource = /\.(?:md|markdown|mdx)$/i.test(base)
  const stem = sanitizeVaultFilenameSegment(base)
  const title = file.title?.trim() || base

  let folder = 'notes'
  const slug = (opts.projectSlug ?? '').trim().replace(/^\/+|\/+$/g, '')
  if (slug) {
    folder = `projects/${slug}`
  } else if (opts.projectDocPath) {
    const cleanProj = normalizeDocPathClean(opts.projectDocPath)
    const m = /^projects\/([^/]+)/.exec(cleanProj)
    if (m?.[1]) folder = `projects/${m[1]}`
  }

  return {
    docPath: `${folder}/${stem}`,
    title,
    isMarkdownSource,
  }
}

/**
 * Build the Vault Markdown body for a Sync-to-Docs snapshot copy.
 * Explicitly annotates that this is an independent snapshot copy (never auto-synced back to repo).
 */
export function buildSyncToDocsBody(
  rawContent: string,
  meta: {
    title: string
    sourcePath?: string
    deviceName?: string
    isMarkdownSource: boolean
    lang: 'zh' | 'en'
    savedAtIso?: string
  },
): string {
  const dateStr = (meta.savedAtIso ?? new Date().toISOString()).slice(0, 10)
  const sourceLabel = [meta.deviceName, meta.sourcePath].filter(Boolean).join(' · ')
  const noticeLine = meta.lang === 'zh'
    ? `> [!note] 独立快照副本${sourceLabel ? ` · 来源：\`${sourceLabel}\`` : ''} · 保存于 ${dateStr}（不会随仓库原文件自动同步）`
    : `> [!note] Independent snapshot copy${sourceLabel ? ` · Source: \`${sourceLabel}\`` : ''} · Saved ${dateStr} (does not auto-sync with the repository file)`

  const trimmed = rawContent.trim()
  if (meta.isMarkdownSource) {
    // Strip existing YAML frontmatter if present so our clean Vault frontmatter is authoritative.
    const withoutFm = trimmed.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim()
    return [
      '---',
      'type: note',
      'zone: open',
      `title: ${JSON.stringify(meta.title)}`,
      `created: ${dateStr}`,
      '---',
      '',
      noticeLine,
      '',
      withoutFm,
      '',
    ].join('\n')
  }

  const ext = (meta.sourcePath ?? '').split('.').pop()?.toLowerCase() ?? ''
  const fenceLang = /^[a-z0-9_-]{1,16}$/.test(ext) ? ext : ''
  return [
    '---',
    'type: note',
    'zone: open',
    `title: ${JSON.stringify(meta.title)}`,
    `created: ${dateStr}`,
    '---',
    '',
    `# ${meta.title}`,
    '',
    noticeLine,
    '',
    `\`\`\`${fenceLang}`,
    trimmed,
    '```',
    '',
  ].join('\n')
}

export const DISPATCH_LIVENESS_THRESHOLD_MS = 2.5 * 60_000
export const SILENCE_LIVENESS_THRESHOLD_MS = 5 * 60_000

export type AcceptanceLivenessKind =
  | 'normal'
  | 'drafting'
  | 'reworking'
  | 'dispatch_error'
  | 'silence_stall'
  | 'paused_by_human'
  | 'fallback_90s'

export interface AcceptanceLivenessState {
  kind: AcceptanceLivenessKind
  elapsedMs: number
  reason?: string
  latestStep?: string
  showRetry: boolean
  showStallActions: boolean
  showFallbackNotice: boolean
  showPausedNotice: boolean
}

/**
 * Two-level rework liveness + state classifier (v4 §A3/§A4):
 *  - Level 1 (2-3m dispatch liveness): surfaces clear error + `[重试]`
 *  - Level 2 (5m silence liveness): surfaces `[查看会话] [催一下] [停止]`
 *  - Cleanly handles `drafting`, `paused_by_human`, and 90s fallback notice.
 */
export function classifyAcceptanceLiveness(
  acceptance: Acceptance & {
    dispatchError?: string
    lastActivityAt?: number
    latestStep?: string
    fallbackMode?: string | boolean
    fallbackReason?: string
    isFallback?: boolean
    taskState?: string
    pausedByHuman?: boolean
  },
  nowMs = Date.now(),
): AcceptanceLivenessState {
  const turnState = acceptance.turnState ?? 'needs_user'
  const showFallbackNotice = Boolean(
    (typeof acceptance.draftFallbackAt === 'number' && acceptance.draftFallbackAt > 0)
    || acceptance.isFallback === true
    || acceptance.fallbackMode === '90s_fallback'
    || acceptance.fallbackMode === 'explicit_only_fallback'
    || acceptance.fallbackMode === true
    || (typeof acceptance.fallbackReason === 'string' && acceptance.fallbackReason.length > 0),
  )
  const showPausedNotice = Boolean(
    acceptance.pausedByHuman === true
    || acceptance.taskState === 'paused_by_human',
  )

  if (showPausedNotice) {
    return {
      kind: 'paused_by_human',
      elapsedMs: 0,
      showRetry: false,
      showStallActions: false,
      showFallbackNotice,
      showPausedNotice: true,
    }
  }

  if (turnState === 'drafting') {
    const start = acceptance.updatedAt ?? acceptance.createdAt ?? nowMs
    return {
      kind: 'drafting',
      elapsedMs: Math.max(0, nowMs - start),
      showRetry: false,
      showStallActions: false,
      showFallbackNotice: false,
      showPausedNotice: false,
    }
  }

  const startedAt = acceptance.reworkStartedAt ?? acceptance.userRepliedAt ?? acceptance.updatedAt ?? acceptance.createdAt ?? nowMs
  const elapsedMs = Math.max(0, nowMs - startedAt)
  const lastEventAt = acceptance.reworkLastEventAt ?? acceptance.lastActivityAt
  const effectiveLastEventAt = lastEventAt !== undefined ? Math.max(lastEventAt, startedAt) : undefined

  if (
    acceptance.livenessState === 'dispatch_error'
    || Boolean(acceptance.dispatchError)
  ) {
    return {
      kind: 'dispatch_error',
      elapsedMs,
      reason: acceptance.livenessDetail ?? acceptance.dispatchError,
      latestStep: acceptance.latestStep,
      showRetry: true,
      showStallActions: false,
      showFallbackNotice,
      showPausedNotice: false,
    }
  }

  if (
    acceptance.livenessState === 'stalled_silent'
    || (
      turnState === 'reworking'
      && elapsedMs >= SILENCE_LIVENESS_THRESHOLD_MS
      && effectiveLastEventAt !== undefined
      && nowMs - effectiveLastEventAt >= SILENCE_LIVENESS_THRESHOLD_MS
    )
  ) {
    return {
      kind: 'silence_stall',
      elapsedMs,
      reason: acceptance.livenessDetail,
      latestStep: acceptance.latestStep,
      showRetry: false,
      showStallActions: true,
      showFallbackNotice,
      showPausedNotice: false,
    }
  }

  if (turnState === 'reworking' || turnState === 'waiting_agent') {
    return {
      kind: 'reworking',
      elapsedMs,
      latestStep: acceptance.latestStep ?? acceptance.livenessDetail,
      showRetry: false,
      showStallActions: false,
      showFallbackNotice,
      showPausedNotice: false,
    }
  }

  if (showFallbackNotice) {
    return {
      kind: 'fallback_90s',
      elapsedMs: 0,
      showRetry: false,
      showStallActions: false,
      showFallbackNotice: true,
      showPausedNotice: false,
    }
  }

  return {
    kind: 'normal',
    elapsedMs: 0,
    showRetry: false,
    showStallActions: false,
    showFallbackNotice: false,
    showPausedNotice: false,
  }
}

export function formatElapsedCompact(ms: number, lang: 'zh' | 'en'): string {
  const secs = Math.max(0, Math.floor(ms / 1000))
  if (secs < 60) return lang === 'zh' ? `${secs}秒` : `${secs}s`
  const mins = Math.floor(secs / 60)
  const rem = secs % 60
  if (mins < 60) {
    return lang === 'zh'
      ? (rem > 0 ? `${mins}分${rem}秒` : `${mins}分钟`)
      : (rem > 0 ? `${mins}m ${rem}s` : `${mins}m`)
  }
  const hrs = Math.floor(mins / 60)
  const remMins = mins % 60
  return lang === 'zh'
    ? (remMins > 0 ? `${hrs}小时${remMins}分` : `${hrs}小时`)
    : (remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`)
}

/** Collect every reminderReadStore key associated with an acceptance card so cross-surface actions clear red dots in 0ms. */
export function collectAcceptanceReminderKeys(
  acceptance: Pick<Acceptance, 'id' | 'replies'>,
): string[] {
  const keys = new Set<string>([`ext:acc:${acceptance.id}`])
  for (const rep of acceptance.replies ?? []) {
    if (rep.by === 'agent' && rep.id) {
      keys.add(`ext:acc:${acceptance.id}:rep:${rep.id}`)
    }
  }
  return [...keys]
}
