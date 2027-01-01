/**
 * Core Bot identity and canonical project/bot path helpers.
 * Pure TypeScript, zero external dependencies; shared across `@anywhereai/protocol`,
 * `server/core`, `node`, `agents`, and `web`.
 */

export const BOTS_DIR = 'bots'
export const BOT_ORG_PATH = 'bots/org'
export const BOT_GUIDE_PATH = 'bots/AGENTS.md'
export const CHIEF_BOT_ID = 'chief'
export const CHIEF_BOT_NAME = 'Anywhere'
export const CHIEF_MEMORY_PATH = 'bots/chief/memory'

export const BOT_ORG_KINDS = ['custom', 'project-bot', 'monitor', 'reporter'] as const
export type BotOrgKind = (typeof BOT_ORG_KINDS)[number]

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/

/** Deterministic FNV-1a 32-bit hex digest for fallback path sanitization (browser & Node safe). */
function shortHash(input: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

/** Stable, safe folder segment under `bots/` for any bot agent id. */
export function botDirSegment(botId: string): string {
  const trimmed = botId.trim()
  if (!trimmed) return 'unknown'
  if (trimmed === CHIEF_BOT_ID) return CHIEF_BOT_ID
  if (SAFE_SEGMENT_RE.test(trimmed) && !trimmed.includes('..') && trimmed !== 'org' && trimmed !== 'AGENTS.md') {
    return trimmed
  }
  const cleaned = trimmed
    .replace(/\.\.+/g, '-')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 48)
  const prefix = cleaned && cleaned !== 'org' && cleaned !== 'chief' ? cleaned : 'bot'
  return `${prefix}-${shortHash(trimmed)}`
}

/** Nameplate doc path for a non-Chief bot (`bots/<seg>/profile`). Returns `null` for Chief (Chief has no nameplate). */
export function botProfilePath(botId: string): string | null {
  const trimmed = botId.trim()
  if (!trimmed || trimmed === CHIEF_BOT_ID) return null
  return `${BOTS_DIR}/${botDirSegment(trimmed)}/profile`
}

/** Personal long-term memory doc path for ANY bot, including Chief (`bots/chief/memory`). */
export function botMemoryPath(botId: string): string {
  const trimmed = botId.trim() || CHIEF_BOT_ID
  if (trimmed === CHIEF_BOT_ID) return CHIEF_MEMORY_PATH
  return `${BOTS_DIR}/${botDirSegment(trimmed)}/memory`
}

export function isBotDocPath(path: string): boolean {
  return path === BOTS_DIR || path.startsWith(`${BOTS_DIR}/`)
}

/**
 * Directory prefix representing a project's home folder.
 * - Folder-based project `projects/alpha/index` -> `projects/alpha`
 * - Legacy flat project `projects/alpha` -> `projects/alpha`
 * - Nested folder-based sub-project `projects/alpha/sub/index` -> `projects/alpha/sub`
 */
export function projectDirOf(docPath: string): string {
  const norm = docPath
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.md$/i, '')
  if (!norm) return ''
  return norm.endsWith('/index') ? norm.slice(0, -'/index'.length) : norm
}

/** Canonical doc path (no `.md`) for a project's config document. Strips `/config` and folder-project `/index`. */
export function projectConfigDocPath(docPath: string | null | undefined, slug: string): string {
  const norm = projectDirOf(
    (docPath ?? '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\/+|\/+$/g, '')
      .replace(/\.md$/i, '')
      .replace(/\/config$/i, ''),
  )
  if (norm) return `${norm}/config`
  const safeSlug = slug.trim().replace(/^\/+|\/+$/g, '') || 'project'
  return `projects/${safeSlug}/config`
}
