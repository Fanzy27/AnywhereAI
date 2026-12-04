/**
 * Per-device shared public Markdown skills directory (`$AA_SKILLS_DIR` or `<AA_HOME>/skills/`, default `~/.anywhereai/skills/`).
 *
 * Skills are stored strictly as plain Markdown files on disk (`<name>/SKILL.md` or `<name>.md`) and are NEVER
 * bundled into JS/TS code. Every agent on the device (Chief, DSH, Claude Code, Codex, OpenCode, Cursor, etc.)
 * can read, customize, or add Markdown skills in this shared directory without rebuilding the app.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ResolvedLocations } from './locations/resolve.ts'

export interface SharedSkillEntry {
  name: string
  description: string
  whenToUse: string
  file: string
  path: string
}

const HERE = dirname(fileURLToPath(import.meta.url))

/** Resolve external plain-Markdown seed skill directories on disk (repo layout or packaged runtime layout). */
export function defaultDeviceSeedSkillDirs(): string[] {
  const candidates = [
    join(HERE, '..', '..', 'skills'),       // repo: platform/node/src -> platform/skills
    join(HERE, '..', '..', '..', 'skills'), // packaged runtime: runtime/packages/node/dist -> runtime/skills
  ]
  const out: string[] = []
  const seen = new Set<string>()
  for (const dir of candidates) {
    if (seen.has(dir)) continue
    seen.add(dir)
    if (existsSync(dir)) out.push(dir)
  }
  return out
}

/** Resolve the device's shared public skills directory (`AA_SKILLS_DIR` > `<AA_HOME>/skills`). */
export function resolveSharedSkillsDir(
  locations: Pick<ResolvedLocations, 'home'>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const explicit = env['AA_SKILLS_DIR']?.trim()
  if (explicit) return explicit
  return join(locations.home.path, 'skills')
}

const SAFE_SKILL_NAME_RE = /^[A-Za-z0-9._-]+$/

function isSafeSkillName(name: string): boolean {
  if (!name || name === '.' || name === '..' || name.startsWith('.')) return false
  return SAFE_SKILL_NAME_RE.test(name)
}

function parseFrontmatter(raw: string, fallbackName: string): { name: string; description: string; whenToUse: string } {
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const match = /^---\n([\s\S]*?)\n---/.exec(text)
  const fm: Record<string, string> = {}
  if (match && match[1] !== undefined) {
    for (const line of match[1].split('\n')) {
      const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line)
      if (!kv || kv[1] === undefined || kv[2] === undefined) continue
      let val = kv[2].trim()
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1)
      }
      fm[kv[1]] = val
    }
  }
  const name = (fm['name'] || fallbackName).trim()
  const description = (fm['description'] || fm['summary'] || name).trim()
  const whenToUse = (fm['whenToUse'] || fm['when'] || '').trim()
  return { name, description, whenToUse }
}

/** Discover all plain Markdown skills (`<name>/SKILL.md` or `<name>.md`, excluding `README.md`) in one directory. */
export function discoverDeviceSkills(skillsDir: string): SharedSkillEntry[] {
  if (!skillsDir || !existsSync(skillsDir)) return []
  let entries
  try {
    entries = readdirSync(skillsDir, { withFileTypes: true })
  } catch {
    return []
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  const found: SharedSkillEntry[] = []
  const seen = new Set<string>()
  for (const ent of entries) {
    if (ent.name.startsWith('.')) continue
    const full = join(skillsDir, ent.name)
    if (ent.isDirectory()) {
      const skillFile = join(full, 'SKILL.md')
      if (!existsSync(skillFile)) continue
      try {
        if (!statSync(skillFile).isFile()) continue
        const meta = parseFrontmatter(readFileSync(skillFile, 'utf8'), ent.name)
        if (!meta.name || seen.has(meta.name)) continue
        seen.add(meta.name)
        found.push({ ...meta, file: `${ent.name}/SKILL.md`, path: skillFile })
      } catch { /* skip unreadable file */ }
    } else if (ent.isFile() && extname(ent.name).toLowerCase() === '.md') {
      if (ent.name.toLowerCase() === 'readme.md') continue
      const stem = basename(ent.name, extname(ent.name))
      try {
        const meta = parseFrontmatter(readFileSync(full, 'utf8'), stem)
        if (!meta.name || seen.has(meta.name)) continue
        seen.add(meta.name)
        found.push({ ...meta, file: ent.name, path: full })
      } catch { /* skip unreadable file */ }
    }
  }
  return found
}

/**
 * Create the device's shared public Markdown skills directory and non-destructively seed any missing
 * plain Markdown skills from external seed directories on disk. Existing files are NEVER overwritten.
 */
export function ensureSharedSkillsDir(opts: {
  skillsDir: string
  seedDirs?: readonly string[]
}): { skillsDir: string; seeded: string[] } {
  const seeded: string[] = []
  try {
    mkdirSync(opts.skillsDir, { recursive: true })
  } catch {
    return { skillsDir: opts.skillsDir, seeded }
  }
  const rootDir = resolve(opts.skillsDir)
  const rootPrefix = rootDir.endsWith(sep) ? rootDir : `${rootDir}${sep}`
  const seeds = opts.seedDirs ?? defaultDeviceSeedSkillDirs()
  for (const seedDir of seeds) {
    for (const entry of discoverDeviceSkills(seedDir)) {
      if (!isSafeSkillName(entry.name)) {
        console.warn(`[skills] skipping seed skill with unsafe name: ${JSON.stringify(entry.name)}`)
        continue
      }
      const targetDir = resolve(rootDir, entry.name)
      const targetFile = resolve(targetDir, 'SKILL.md')
      const flatFile = resolve(rootDir, `${entry.name}.md`)
      if (
        !targetDir.startsWith(rootPrefix) ||
        !targetFile.startsWith(rootPrefix) ||
        !flatFile.startsWith(rootPrefix)
      ) {
        console.warn(`[skills] skipping seed skill outside skillsDir: ${JSON.stringify(entry.name)}`)
        continue
      }
      if (existsSync(targetFile) || existsSync(flatFile)) continue
      try {
        const content = readFileSync(entry.path, 'utf8')
        mkdirSync(targetDir, { recursive: true })
        writeFileSync(targetFile, content, 'utf8')
        seeded.push(entry.name)
      } catch { /* non-fatal */ }
    }
  }
  return { skillsDir: opts.skillsDir, seeded }
}
