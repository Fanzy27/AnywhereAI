// Built-in on-demand skills shipped with the AnywhereAI Super Agent runtime.
// Synced idempotently into `$DSH_HOME/skills/<name>/SKILL.md` at host boot so DSH's native `skill` tool
// and slash-command/skills discovery load them ONLY on demand without bloating the system prompt.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
export const BUILTIN_SKILLS_DIR = join(HERE, 'builtin-skills')

/** Compact index referenced from Chief's platform contract (never embeds full skill bodies). */
export const BUILTIN_SKILL_INDEX = Object.freeze([
  Object.freeze({
    name: 'scheduled-wake',
    summary: '周期定时任务（每 N 分钟/小时、每天时刻）与条件监控自唤醒脚本',
    whenToUse: '需创建周期定时或条件监控时按需加载',
    file: 'scheduled-wake/SKILL.md',
  }),
  Object.freeze({
    name: 'custom-source',
    summary: '自定义信息源接入（Webhook/HTTP 极简推送、外部桥接脚本、WeFlow 独立桥与受限平台合规配置）',
    whenToUse: '需帮用户配置或排查自定义信息源（如 WeFlow、企微、钉钉、iMessage、n8n、自写脚本）时按需加载',
    file: 'custom-source/SKILL.md',
  }),
])

/** Read the full Markdown body of one built-in skill by name (returns undefined if unknown). */
export function readBuiltinSkill(name) {
  const entry = BUILTIN_SKILL_INDEX.find((s) => s.name === name)
  if (!entry) return undefined
  const src = join(BUILTIN_SKILLS_DIR, entry.file)
  if (!existsSync(src)) return undefined
  return readFileSync(src, 'utf8')
}

/**
 * Idempotently sync every built-in skill into `$DSH_HOME/skills/<name>/SKILL.md` (and any optional extra skill roots).
 * Only rewrites a target file when missing or when its content differs, so startup is fast and non-destructive.
 */
export function syncBuiltinSkills({ dshHome, extraSkillRoots = [] } = {}) {
  const roots = []
  if (typeof dshHome === 'string' && dshHome.trim() !== '') {
    roots.push(join(dshHome.trim(), 'skills'))
  }
  for (const r of extraSkillRoots) {
    if (typeof r === 'string' && r.trim() !== '') roots.push(r.trim())
  }
  const synced = []
  for (const entry of BUILTIN_SKILL_INDEX) {
    const content = readBuiltinSkill(entry.name)
    if (content === undefined) continue
    for (const root of roots) {
      const targetDir = join(root, entry.name)
      const targetFile = join(targetDir, 'SKILL.md')
      try {
        mkdirSync(targetDir, { recursive: true })
        const existing = existsSync(targetFile) ? readFileSync(targetFile, 'utf8') : undefined
        if (existing !== content) {
          writeFileSync(targetFile, content, 'utf8')
        }
        synced.push({ name: entry.name, path: targetFile, updated: existing !== content })
      } catch {
        // Non-fatal: never block host boot on an unwritable skill directory
      }
    }
  }
  return synced
}
