// Shared per-device Markdown skills discovery & non-destructive syncing.
// Skills are stored strictly as plain Markdown files in each device's shared public directory
// (`$AA_SKILLS_DIR`, or `$AA_HOME/skills`, default `~/.anywhereai/skills/`) — NEVER hardcoded or bundled in JS.
// Both Chief and local device agents (DSH, Claude Code, Codex, OpenCode, etc.) can read, edit, or add
// `<name>/SKILL.md` (or `<name>.md`) files directly in that directory on demand.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
export const BUILTIN_SKILLS_DIR = join(HERE, 'builtin-skills')
export const REPO_SHARED_SKILLS_DIR = join(HERE, '..', '..', 'skills')

/** Resolve external plain-Markdown seed directories present on disk (repo, packaged runtime, legacy builtin-skills). */
export function defaultSeedSkillDirs() {
  const candidates = [
    REPO_SHARED_SKILLS_DIR,
    join(HERE, '..', '..', '..', 'skills'), // packaged desktop runtime / server bundle layout
    BUILTIN_SKILLS_DIR,
  ]
  const out = []
  const seen = new Set()
  for (const dir of candidates) {
    if (!dir || seen.has(dir)) continue
    seen.add(dir)
    if (existsSync(dir)) out.push(dir)
  }
  return out
}

/**
 * Resolve the per-device shared public skills directory.
 * Precedence: `AA_SKILLS_DIR` > `$AA_HOME/skills` > (optional fallback `~/.anywhereai/skills`).
 */
export function resolveSharedSkillsDir(env = process.env, { fallbackHome = false } = {}) {
  const explicit = typeof env?.AA_SKILLS_DIR === 'string' ? env.AA_SKILLS_DIR.trim() : ''
  if (explicit) return explicit
  const aaHome = typeof env?.AA_HOME === 'string' ? env.AA_HOME.trim() : ''
  if (aaHome) return join(aaHome, 'skills')
  if (fallbackHome) return join(homedir(), '.anywhereai', 'skills')
  return undefined
}

/** Parse standard YAML frontmatter (`name`, `description`, `whenToUse`) from a plain Markdown skill file. */
export function parseSkillFrontmatter(raw, fallbackName = '') {
  const text = String(raw || '').replace(/\r\n?/g, '\n')
  const match = /^---\n([\s\S]*?)\n---/.exec(text)
  const fm = {}
  if (match) {
    for (const line of match[1].split('\n')) {
      const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line)
      if (!kv) continue
      let val = kv[2].trim()
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1)
      }
      fm[kv[1]] = val
    }
  }
  const name = (fm.name || fallbackName).trim()
  const summary = (fm.description || fm.summary || '').trim()
  const whenToUse = (fm.whenToUse || fm.when || '').trim()
  return { name, summary, whenToUse }
}

/** Scan one directory for `<name>/SKILL.md` and standalone `<name>.md` (excluding README.md). */
function scanSkillDirectory(dir) {
  const found = []
  if (!dir || !existsSync(dir)) return found
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return found
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const ent of entries) {
    if (ent.name.startsWith('.')) continue
    const full = join(dir, ent.name)
    if (ent.isDirectory()) {
      const skillFile = join(full, 'SKILL.md')
      if (!existsSync(skillFile)) continue
      try {
        if (!statSync(skillFile).isFile()) continue
        const raw = readFileSync(skillFile, 'utf8')
        const meta = parseSkillFrontmatter(raw, ent.name)
        if (!meta.name) continue
        found.push({
          name: meta.name,
          summary: meta.summary || meta.name,
          whenToUse: meta.whenToUse,
          file: `${ent.name}/SKILL.md`,
          path: skillFile,
        })
      } catch { /* ignore unreadable skill file */ }
    } else if (ent.isFile() && extname(ent.name).toLowerCase() === '.md') {
      if (ent.name.toLowerCase() === 'readme.md') continue
      const stem = basename(ent.name, extname(ent.name))
      try {
        const raw = readFileSync(full, 'utf8')
        const meta = parseSkillFrontmatter(raw, stem)
        if (!meta.name) continue
        found.push({
          name: meta.name,
          summary: meta.summary || meta.name,
          whenToUse: meta.whenToUse,
          file: ent.name,
          path: full,
        })
      } catch { /* ignore unreadable skill file */ }
    }
  }
  return found
}

/**
 * Dynamically discover all Markdown skills from the device shared directory (highest priority)
 * plus optional external seed directories on disk. Nothing is hardcoded in JS.
 */
export function discoverSharedSkills({ sharedSkillsDir, seedDirs } = {}) {
  const dirs = []
  if (typeof sharedSkillsDir === 'string' && sharedSkillsDir.trim()) {
    dirs.push(sharedSkillsDir.trim())
  }
  const seeds = Array.isArray(seedDirs) ? seedDirs : defaultSeedSkillDirs()
  for (const d of seeds) {
    if (typeof d === 'string' && d.trim()) dirs.push(d.trim())
  }
  const byName = new Map()
  for (const dir of dirs) {
    for (const entry of scanSkillDirectory(dir)) {
      if (!byName.has(entry.name)) {
        byName.set(entry.name, entry)
      }
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/** Read the full Markdown body of one skill by name from the shared directory (or external seed directories). */
export function readSharedSkill(name, opts = {}) {
  if (typeof name !== 'string' || !name.trim()) return undefined
  const target = name.trim()
  const entry = discoverSharedSkills(opts).find((s) => s.name === target)
  if (!entry || !existsSync(entry.path)) return undefined
  try {
    return readFileSync(entry.path, 'utf8')
  } catch {
    return undefined
  }
}

/**
 * Non-destructively ensure the per-device shared public skills directory (`$AA_HOME/skills/`) is populated
 * with plain Markdown seed files (NEVER overwriting existing user-edited files), and mirror all skills
 * from the shared directory into `$DSH_HOME/skills/` (and any `extraSkillRoots`) so DSH's native `skill`
 * tool discovers every shared skill automatically.
 */
export function syncSharedSkills({ sharedSkillsDir, dshHome, extraSkillRoots = [], seedDirs } = {}) {
  const synced = []
  const seeds = Array.isArray(seedDirs) ? seedDirs : defaultSeedSkillDirs()
  const sharedDir = typeof sharedSkillsDir === 'string' && sharedSkillsDir.trim() ? sharedSkillsDir.trim() : ''

  // 1) Seed missing plain-Markdown skills into the device's shared public skills directory (never overwrite user edits).
  if (sharedDir) {
    try {
      mkdirSync(sharedDir, { recursive: true })
    } catch { /* non-fatal */ }
    const seedEntries = discoverSharedSkills({ seedDirs: seeds })
    for (const entry of seedEntries) {
      const targetDir = join(sharedDir, entry.name)
      const targetFile = join(targetDir, 'SKILL.md')
      if (existsSync(targetFile) || existsSync(join(sharedDir, `${entry.name}.md`))) {
        synced.push({ name: entry.name, path: existsSync(targetFile) ? targetFile : join(sharedDir, `${entry.name}.md`), updated: false, scope: 'shared' })
        continue
      }
      try {
        const content = readFileSync(entry.path, 'utf8')
        mkdirSync(targetDir, { recursive: true })
        writeFileSync(targetFile, content, 'utf8')
        synced.push({ name: entry.name, path: targetFile, updated: true, scope: 'shared' })
      } catch { /* non-fatal */ }
    }
  }

  // 2) Mirror all discovered shared skills into DSH's skill roots so DSH's native `skill` tool sees them.
  const runtimeRoots = []
  if (typeof dshHome === 'string' && dshHome.trim() !== '') {
    runtimeRoots.push(join(dshHome.trim(), 'skills'))
  }
  for (const r of extraSkillRoots) {
    if (typeof r === 'string' && r.trim() !== '') runtimeRoots.push(r.trim())
  }
  if (runtimeRoots.length === 0) return synced

  const allSkills = discoverSharedSkills({ sharedSkillsDir: sharedDir || undefined, seedDirs: seeds })
  for (const entry of allSkills) {
    let content
    try {
      content = readFileSync(entry.path, 'utf8')
    } catch {
      continue
    }
    for (const root of runtimeRoots) {
      if (sharedDir && root === sharedDir) continue
      const targetDir = join(root, entry.name)
      const targetFile = join(targetDir, 'SKILL.md')
      try {
        mkdirSync(targetDir, { recursive: true })
        const existing = existsSync(targetFile) ? readFileSync(targetFile, 'utf8') : undefined
        if (existing !== content) {
          writeFileSync(targetFile, content, 'utf8')
        }
        synced.push({ name: entry.name, path: targetFile, updated: existing !== content, scope: 'runtime' })
      } catch {
        // Non-fatal: never block host boot on an unwritable skill directory
      }
    }
  }
  return synced
}

// Backwards-compatible aliases (all dynamically backed by plain Markdown files on disk)
export const readBuiltinSkill = readSharedSkill
export const syncBuiltinSkills = syncSharedSkills
export function getBuiltinSkillIndex(opts = {}) {
  return discoverSharedSkills(opts)
}
