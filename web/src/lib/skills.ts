// Built-in skill registry. A skill is a Markdown file under src/skills/ (imported as text via Vite `?raw`) with frontmatter:
//   id · label_zh/label_en · when_zh/when_en · guides (comma list: AGENTS.md files the agent must read first) · tools (comma list)
// and a body split by `<!-- lang:zh -->` / `<!-- lang:en -->` markers; each body has `## Steps` and `## Checklist` sections.
// Invoked from the chat composer as `/<id> …` (first-message prefix). The hub loads the same file for the agent.
import type { Lang } from '../data/types'
import customizeDocs from '../skills/customize-docs.md?raw'
import docsStructure from '../skills/docs-structure.md?raw'
import restorePack from '../skills/restore-pack.md?raw'
import scheduledWake from '../skills/scheduled-wake.md?raw'
import customSource from '../skills/custom-source.md?raw'

export interface Skill {
  id: string
  label: Record<Lang, string>
  when: Record<Lang, string>
  /** AGENTS.md paths to read before anything else (resolved further by lib/guides requiredGuides for the touched document) */
  guides: string[]
  /** tools the skill may call */
  tools: string[]
  /** full skill text per language (what the agent receives) */
  body: Record<Lang, string>
  steps: Record<Lang, string[]>
  checklist: Record<Lang, string[]>
}

const list = (v: string | undefined) => (v ?? '').split(',').map((x) => x.trim()).filter(Boolean)

/** Parse one skill file. Pure; throws nothing — missing parts come back empty. */
export function parseSkill(raw: string): Skill {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(raw.replace(/\r\n?/g, '\n'))
  const fm: Record<string, string> = {}
  for (const l of (m?.[1] ?? '').split('\n')) { const kv = /^([\w-]+)\s*:\s*(.*)$/.exec(l); if (kv) fm[kv[1]] = kv[2].trim() }
  const body = m?.[2] ?? ''
  const part = (lang: Lang) => { const mm = new RegExp(`<!--\\s*lang:${lang}\\s*-->([\\s\\S]*?)(?=<!--\\s*lang:|$)`).exec(body); return (mm?.[1] ?? '').trim() }
  const items = (text: string, names: string[]) => {
    const re = new RegExp(`^##\\s+(?:${names.join('|')})\\s*\\n([\\s\\S]*?)(?=^##\\s|(?![\\s\\S]))`, 'm')
    return (re.exec(text)?.[1] ?? '').split('\n').filter((l) => /^\s*(?:\d+[.)]|[-*])\s+/.test(l)).map((l) => l.replace(/^\s*(?:\d+[.)]|[-*])\s+/, '').trim())
  }
  const zh = part('zh'), en = part('en')
  return {
    id: fm.id ?? '',
    label: { zh: fm.label_zh ?? fm.id ?? '', en: fm.label_en ?? fm.id ?? '' },
    when: { zh: fm.when_zh ?? '', en: fm.when_en ?? '' },
    guides: list(fm.guides), tools: list(fm.tools),
    body: { zh, en },
    steps: { zh: items(zh, ['步骤']), en: items(en, ['Steps']) },
    checklist: { zh: items(zh, ['检查清单']), en: items(en, ['Checklist']) },
  }
}

export const SKILLS: Skill[] = [parseSkill(customizeDocs), parseSkill(docsStructure), parseSkill(restorePack), parseSkill(scheduledWake), parseSkill(customSource)]
export const skillById = (id: string) => SKILLS.find((s) => s.id === id)

/** `/customize-docs 请把…` → { skill, rest } ; null when the text does not start with a known skill invocation. */
export function matchSkill(text: string): { skill: Skill; rest: string } | null {
  const m = /^\/([\w-]+)(?:\s+([\s\S]*))?$/.exec(text.trim())
  const skill = m ? skillById(m[1]) : undefined
  return m && skill ? { skill, rest: (m[2] ?? '').trim() } : null
}
